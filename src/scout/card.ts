// Flag card: asks Tirion once how a repo registers flags, checks the answer in code, and saves it.
// Run by a person (src/cli/learn.ts). Nothing in the night or run code may import this.
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { limitErrorFrom, runTirion } from "../tools/tirion.ts";
import { defaultGitRun } from "../tools/git.ts";
import type { GitRun } from "../tools/git.ts";
import { parseTargets, parseYamlSubset } from "../targets/config.ts";
import type { FlagDiscovery } from "../targets/config.ts";
import { matchesGlob } from "../targets/glob.ts";
import { resolveInside, safeFlagName } from "../validate.ts";
import { readCardEntries } from "./discover.ts";

export interface Card {
  globs: string[];
  entryPattern: string;
  stageOk: string[];
  forceOnHint: string;
}

export type CardEntry = ReturnType<typeof readCardEntries>[number];

export interface CardDeps {
  tirion?: typeof runTirion;
  readEntries?: typeof readCardEntries;
  git?: (repoDir: string) => GitRun;
}

export interface LearnedCard {
  card: Card;
  entries: CardEntry[];
}

export interface TargetInfo {
  repoDir: string;
  ageSource: string;
}

const CARD_KEYS = ["globs", "entryPattern", "stageOk", "forceOnHint"];
const MAX_PATTERN = 500;
const MAX_FLAGS = 1000;
const WORDS = new Set(["true", "false", "default", "name", "string", "nil", "null", "func", "return"]);
const SKIP_DIRS = new Set([".git", "node_modules"]);
const GREP_PARALLEL = 8;

export const CARD_PROMPT = `Read this repository and find how it registers feature flags. Do not edit, create or delete any file.
Reply with ONLY a JSON object, no other text:
{"globs":[],"entryPattern":"","stageOk":[],"forceOnHint":""}

- globs: repo-relative paths or globs (only *, ** and ?) of the files that register feature flags. Not test files.
- entryPattern: a JavaScript regular expression source (no slashes; at most ${MAX_PATTERN} characters; one line). It is applied with flags "gm"
  to the text of those files with comments blanked. Each match is one registration of a flag that is ON by default.
  It must have a named group (?<name>...) capturing the flag name, and, if the repo has maturity stages, a named group
  (?<stage>...) capturing the stage label.
- stageOk: the stage labels, exactly as (?<stage>) captures them, that mean the feature is finished. [] without stages.
- forceOnHint: one sentence telling a test writer how to force a flag on in a test; write {flag} where the flag name goes.
`;

/** Finds the target in the targets file (flagDiscovery may be missing or incomplete) and its checkout. */
export function readTargetInfo(text: string, target: string, src = "targets"): TargetInfo {
  const root = parseYamlSubset(text, src);
  const t = Object.hasOwn(root, target) ? root[target] : undefined;
  if (t === undefined || typeof t === "string" || Array.isArray(t)) throw new Error(`target ${JSON.stringify(target)} is not in ${src}`);
  if (typeof t.localDir !== "string" || !t.localDir || t.localDir.includes("\0")) throw new Error(`target ${JSON.stringify(target)} has no localDir in ${src}`);
  const fd = t.flagDiscovery;
  const age = fd !== undefined && typeof fd !== "string" && !Array.isArray(fd) ? fd.ageSource : undefined;
  // Resolved against the current directory, as Scout and the run code do.
  return { repoDir: resolve(t.localDir), ageSource: typeof age === "string" && age ? age : "git log" };
}

/** Every balanced `{...}` span in the text, outermost first, ignoring braces inside strings. */
function jsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let start = text.indexOf("{");
  while (start >= 0) {
    let next = start + 1;
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>);
          next = i + 1;
        } catch {
          // not JSON (prose braces); try the next opening brace
        }
        break;
      }
    }
    start = text.indexOf("{", next);
  }
  return out;
}

const oneLine = (v: unknown): v is string => typeof v === "string" && !/[\0\r\n]/.test(v);
const lines = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => oneLine(x) && x !== "");

/** The card from Tirion's reply: JSON possibly inside fences or prose, with exactly the expected keys and types. */
export function parseCardReply(reply: string): Card {
  const found = jsonObjects(reply).filter((o) => Object.hasOwn(o, "entryPattern")).pop();
  if (!found) throw new Error("Tirion's reply has no JSON card");
  const extra = Object.keys(found).filter((k) => !CARD_KEYS.includes(k));
  if (extra.length) throw new Error(`the card has unknown keys: ${JSON.stringify(extra)}`);
  const { globs, entryPattern, stageOk, forceOnHint } = found;
  if (!lines(globs)) throw new Error("card globs must be a list of non-empty one-line strings");
  if (!oneLine(entryPattern)) throw new Error("card entryPattern must be a one-line string");
  if (!lines(stageOk)) throw new Error("card stageOk must be a list of non-empty one-line strings");
  if (!oneLine(forceOnHint) || !forceOnHint.trim()) throw new Error("card forceOnHint must be a non-empty one-line string");
  return { globs, entryPattern, stageOk, forceOnHint };
}

function checkPattern(card: Card): void {
  const p = card.entryPattern;
  if (!p) throw new Error("bad entryPattern: it is empty");
  if (p.length > MAX_PATTERN) throw new Error(`bad entryPattern: over ${MAX_PATTERN} characters`);
  let groups: Record<string, unknown>;
  try {
    new RegExp(p, "gm");
    // The added empty alternative always matches, which lists the named groups.
    groups = new RegExp(`${p}|`).exec("")?.groups ?? {};
  } catch (e) {
    throw new Error(`bad entryPattern: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!Object.hasOwn(groups, "name")) throw new Error("bad entryPattern: it has no (?<name>) group");
  if (Object.hasOwn(groups, "stage") && !card.stageOk.length) throw new Error("entryPattern has a stage group but stageOk is empty");
}

function repoFiles(root: string, dir: string = root, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) repoFiles(root, join(dir, e.name), out);
    } else if (e.isFile()) out.push(relative(root, join(dir, e.name)).replace(/\\/g, "/"));
  }
  return out;
}

/** Normalises the globs and returns the files they match; each must stay inside the repo and match something. */
function checkGlobs(repoDir: string, globs: string[]): { globs: string[]; files: string[] } {
  if (!globs.length) throw new Error("the card has no globs");
  const all = repoFiles(resolve(repoDir));
  const files = new Set<string>();
  const clean = globs.map((raw) => {
    const g = raw.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
    if (isAbsolute(g) || g.startsWith("/") || /^[A-Za-z]:/.test(g)) throw new Error(`glob must not be absolute: ${JSON.stringify(raw)}`);
    if (g.includes("..")) throw new Error(`glob must not contain "..": ${JSON.stringify(raw)}`);
    resolveInside(repoDir, g);
    const hits = all.filter((f) => (/[*?]/.test(g) ? matchesGlob(f, [g]) : f === g));
    if (!hits.length) throw new Error(`glob matches no file: ${JSON.stringify(raw)}`);
    for (const h of hits) files.add(h);
    return g;
  });
  return { globs: clean, files: [...files] };
}

function checkNames(entries: CardEntry[]): void {
  if (!entries.length) throw new Error("no flag found with this card");
  if (entries.length > MAX_FLAGS) throw new Error(`more than ${MAX_FLAGS} flags found (${entries.length}); the pattern is too broad`);
  for (const { name } of entries) {
    let safe = true;
    try {
      safeFlagName(name);
    } catch {
      safe = false;
    }
    if (!safe || name.length < 3 || WORDS.has(name.toLowerCase())) throw new Error(`not a usable flag name: ${JSON.stringify(name)}`);
  }
  if (!entries.some((e) => e.ok)) throw new Error("no flag found has an allowed stage (no ok flag)");
}

/** Real flags are used somewhere: at least half the names must appear in a tracked file outside the card's files. */
async function checkUsed(git: GitRun, names: string[], cardFiles: Set<string>): Promise<void> {
  let used = 0;
  for (let i = 0; i < names.length; i += GREP_PARALLEL) {
    const hits = await Promise.all(
      names.slice(i, i + GREP_PARALLEL).map(async (name) => {
        const r = await git(["grep", "-l", "-z", "-I", "-w", "-F", "--no-color", "-e", name, "--", "."]);
        if (r.code !== 0 && r.code !== 1) throw new Error(`git grep failed (exit ${r.code})`);
        return r.out.split("\0").some((f) => f !== "" && !cardFiles.has(f));
      }),
    );
    used += hits.filter(Boolean).length;
  }
  if (used * 2 < names.length) {
    throw new Error(`only ${used} of ${names.length} names appear outside the card's files; they are not real flags`);
  }
}

async function status(git: GitRun): Promise<string> {
  const r = await git(["status", "--porcelain"]);
  if (r.code !== 0) throw new Error("git status failed; localDir must be a git checkout");
  return r.out;
}

/** Asks Tirion for a card and checks it. Throws with the reason when it must not be saved. */
export async function learnCard(o: { repoDir: string; ageSource: string; deps?: CardDeps }): Promise<LearnedCard> {
  const git = (o.deps?.git ?? defaultGitRun)(o.repoDir);
  const before = await status(git);
  const result = await (o.deps?.tirion ?? runTirion)({ prompt: CARD_PROMPT, cwd: o.repoDir, timeoutSec: 900 });
  if ((await status(git)) !== before) throw new Error("refused: the repo changed during the Tirion call (git status differs); check it by hand");
  if (result.limited) throw new Error(limitErrorFrom(result).message);
  if (!result.ok) {
    const detail = result.stderrTail.trim() || result.finalText;
    throw new Error(`Tirion call failed (exit ${result.exitCode}, outcome ${result.outcomeStatus ?? "none"})${detail ? `: ${detail}` : ""}`);
  }
  const reply = parseCardReply(result.finalText);
  checkPattern(reply);
  const { globs, files } = checkGlobs(o.repoDir, reply.globs);
  const card: Card = { ...reply, globs };
  const entries = (o.deps?.readEntries ?? readCardEntries)(o.repoDir, discoveryFor(card, o.ageSource));
  checkNames(entries);
  const cardFiles = new Set([...files, ...entries.map((e) => e.file)]);
  await checkUsed(git, [...new Set(entries.map((e) => e.name))], cardFiles);
  return { card, entries };
}

function discoveryFor(card: Card, ageSource: string): FlagDiscovery {
  return { ...card, onByDefault: "flag card (entryPattern)", ageSource };
}

export function formatReport({ card, entries }: LearnedCard): string {
  const scanned = entries.filter((e) => e.ok).length;
  return [
    "Card:",
    JSON.stringify(card, null, 2),
    "",
    "Flags found:",
    ...entries.map((e) => `  ${e.name}  ${e.file}:${e.line}  stage=${e.stage ?? "-"}  ${e.ok ? "scan" : "skip"}`),
    "",
    `${entries.length} found, ${scanned} will be scanned, ${entries.length - scanned} skipped`,
  ].join("\n");
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** False for a blank line or a `#` comment (no stray line break inside it). */
const isContent = (l: string) => {
  const t = l.trim();
  return t !== "" && (!t.startsWith("#") || /[\r\u2028\u2029]/.test(t));
};
const indentOf = (l: string) => l.length - l.replace(/^ +/, "").length;

/** New targets text with only the target's flagDiscovery block replaced (or added). */
export function withDiscovery(text: string, target: string, card: Card, ageSource: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // Lines that keep their "\n".
  const all = text.split(/(?<=\n)/).filter(Boolean);
  const body = (l: string) => l.replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
  const start = all.findIndex((l) => body(l).startsWith(`${target}:`) && /^(\s|$)/.test(body(l).slice(target.length + 1)));
  if (start < 0) throw new Error(`cannot find target ${JSON.stringify(target)} in the targets file`);
  // Index after the last content line of the block opened at `from`; trailing comments and blanks stay outside.
  const blockEnd = (from: number, indent: number) => {
    let end = from + 1;
    for (let i = from + 1; i < all.length; i++) {
      const l = body(all[i]!);
      if (!isContent(l)) continue;
      if (indentOf(l) <= indent) break;
      end = i + 1;
    }
    return end;
  };
  const targetEnd = blockEnd(start, 0);
  let head = -1;
  for (let i = start + 1; i < targetEnd; i++) {
    if (/^ {2}flagDiscovery:(\s|$)/.test(body(all[i]!))) head = i;
  }
  const from = head < 0 ? targetEnd : head;
  const to = head < 0 ? targetEnd : blockEnd(head, 2);
  const header = head >= 0 && /^ {2}flagDiscovery:\s*(#.*)?$/.test(body(all[head]!)) ? body(all[head]!) : "  flagDiscovery:";
  const comments = all.slice(from + 1, to).map(body).filter((l) => /^\s*#/.test(l));
  const list = (key: string, items: string[]) => (items.length ? [`    ${key}:`, ...items.map((i) => `      - ${quote(i)}`)] : []);
  const block = [
    header,
    ...comments,
    ...list("globs", card.globs),
    `    onByDefault: ${quote("flag card (entryPattern)")}`,
    `    ageSource: ${quote(ageSource)}`,
    `    entryPattern: ${quote(card.entryPattern)}`,
    ...list("stageOk", card.stageOk),
    `    forceOnHint: ${quote(card.forceOnHint)}`,
  ];
  const before = all.slice(0, from).join("");
  return `${before}${before.endsWith("\n") ? "" : eol}${block.join(eol)}${eol}${all.slice(to).join("")}`;
}

/** Writes the card into the targets file, only if the new text still parses. */
export function saveCard(targetsFile: string, target: string, card: Card): void {
  const text = readFileSync(targetsFile, "utf8");
  const next = withDiscovery(text, target, card, readTargetInfo(text, target, targetsFile).ageSource);
  try {
    parseTargets(next, targetsFile);
  } catch (e) {
    throw new Error(`not saved: the new targets file would not parse: ${e instanceof Error ? e.message : String(e)}`);
  }
  const tmp = `${targetsFile}.tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, targetsFile);
}
