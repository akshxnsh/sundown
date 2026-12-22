// Night Editor part 2: deterministic Markdown report plus a claim check against the facts.
import { nightEndWords } from "../report/endWords.ts";
import type { LogEvent } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { flagLabel } from "./facts.ts";
import type { FlagFacts, NightFacts } from "./facts.ts";
import { trimEndChars } from "../text.ts";

/** One optional model-written line per flag name. */
export type Prose = Record<string, string>;

export interface EditorLog {
  write(event: NewLogEvent): LogEvent | unknown;
}

export type AskModel = (prompt: string) => Promise<string>;

const PROSE_PREFIX = "> ";

const ref = (lines: number[]): string => (lines.length ? `[log L${lines[0]}]` : "[log n/a]");
const flagRef = (f: FlagFacts): string => ref([...f.evidence.map((e) => e.line), ...f.sendBacks.map((s) => s.line)]);

export function formatDuration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

const money = (n: number): string => `$${n.toFixed(2)}`;
const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function topLine(facts: NightFacts): string {
  const t = facts.totals;
  return (
    `Overnight: ${count(t.ready, "pull request")} ready, ${count(t.linesRemoved, "dead line")} removed, ` +
    `${t.held} held, ${t.failed} failed. ${money(t.costUsd)}, ${formatDuration(t.durationSec)}. ` +
    ref(t.evidence.map((e) => e.line))
  );
}

function headline(facts: NightFacts): string {
  const s = facts.sonar;
  return `SonarQube caught ${count(s.keysFound.length, "issue")} on Sundown's own pull requests; ${s.keysFixed.length} ${s.keysFixed.length === 1 ? "was" : "were"} fixed after Court sent them back. ${ref(facts.flags.flatMap((f) => f.sendBacks.filter((b) => b.sonarKeys.length).map((b) => b.line)))}`;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

function localHhmm(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown" : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** One line saying why an organic-fill night ended; empty when the log has no night_end event. */
function nightEndLine(facts: NightFacts): string[] {
  const n = facts.nightEnd;
  if (!n) return [];
  const words = nightEndWords(n.reason, n.message);
  if (!words) return [];
  let detail = ".";
  if (n.reason === "repos_exhausted" && n.message === undefined) detail = ` (${n.reposDone.join(", ")}).`;
  else if (n.reason === "end_time") detail = ` (${localHhmm(n.endAtIso)}). Not reached: ${n.reposNotDone.length ? n.reposNotDone.join(", ") : "none"}.`;
  return [`Why the night ended: ${words}${detail} ${ref([n.line])}`, ""];
}

const ROLES: [string, string][] = [
  ["scout", "scout"],
  ["surgeon", "surgeon"],
  ["testMedic", "test medic"],
  ["court", "court"],
];

function whoDidWhat(facts: NightFacts): string[] {
  const out = ["| flag | scout | surgeon | test medic | court | outcome |", "| --- | --- | --- | --- | --- | --- |"];
  for (const f of facts.flags) {
    const cells = ROLES.map(([role]) => {
      const to = [...new Set(f.handoffs.filter((h) => h.from === role).map((h) => h.to))];
      const parts = to.length ? [`hands to ${to.join(", ")}`] : [];
      const calls = f.tirionCallsByRole[role];
      if (calls) parts.push(count(calls, "Tirion call"));
      return parts.join("; ") || "-";
    });
    out.push(`| \`${flagLabel(f, facts.flags)}\` | ${cells.join(" | ")} | ${f.outcome} ${flagRef(f)} |`);
  }
  return out;
}

function sunset(f: FlagFacts, name: string, prose?: string): string[] {
  const gate = f.retries === 0 ? "Gate green on the first try" : `Gate green after ${count(f.retries, "send-back")}`;
  const out = [
    `- \`${name}\`: ${count(f.linesRemoved, "line")} removed across ${count(f.filesChanged, "file")}. ${gate}. ` +
      `${f.prUrl ? `PR ${f.prUrl}` : "No PR link logged"} ${flagRef(f)}`,
  ];
  if (prose) out.push(`  ${PROSE_PREFIX}${prose.replace(/\s+/g, " ").trim()} ${flagRef(f)}`);
  return out;
}

function wrong(facts: NightFacts): string[] {
  const out: string[] = [];
  for (const r of facts.restarts) {
    out.push(
      `- Restart at ${r.at}${r.flag ? ` on \`${r.flag}\`` : ""}: skipped ${r.skipped.length ? r.skipped.join(", ") : "no steps"}; resumed at ${r.resumedAt}. ${ref([r.line])}`,
    );
  }
  for (const f of facts.flags) {
    for (const s of f.sendBacks) {
      const why = [...s.checks, ...s.sonarKeys.map((k) => `\`${k}\``)].join(", ") || "no check recorded";
      out.push(`- \`${flagLabel(f, facts.flags)}\` sent back (attempt ${s.attempt}): ${why}. ${ref([s.line])}`);
    }
    if (f.outcome === "failed") out.push(`- \`${flagLabel(f, facts.flags)}\` failed after ${formatDuration(f.durationSec)} of work. ${flagRef(f)}`);
  }
  const p = facts.limitPauses;
  if (p.count > 0) {
    out.push(`- Time lost to ${count(p.count, "limit pause")}: ${formatDuration(p.totalWaitSec)} waiting. ${ref(p.evidence.map((e) => e.line))}`);
  }
  if (out.length > 0) return out;

  out.push("- No failures tonight. What was risky:");
  const big = [...facts.flags].filter((f) => f.outcome === "ready").sort((a, b) => b.linesRemoved - a.linesRemoved)[0];
  if (big) {
    out.push(
      `- Largest change: \`${flagLabel(big, facts.flags)}\` removed ${count(big.linesRemoved, "line")} across ${count(big.filesChanged, "file")}; a person must review it. ${flagRef(big)}`,
    );
  }
  const held = facts.flags.filter((f) => f.outcome === "held");
  if (held.length) out.push(`- ${count(held.length, "flag")} held for a person, so the night did not cover everything. ${flagRef(held[0]!)}`);
  if (!big && !held.length) out.push("- No flag reached a verdict, so there is nothing to review. [log n/a]");
  return out;
}

export function renderMarkdown(facts: NightFacts, o: { prose?: Prose } = {}): string {
  const prose = o.prose ?? {};
  const ready = facts.flags.filter((f) => f.outcome === "ready");
  const held = facts.flags.filter((f) => f.outcome === "held");
  const L: string[] = ["# Morning Report", "", topLine(facts), "", headline(facts), "", ...nightEndLine(facts), "## Sunset notices", ""];
  if (ready.length === 0) L.push("- No flag was removed tonight. [log n/a]");
  for (const f of ready) L.push(...sunset(f, flagLabel(f, facts.flags), prose[flagLabel(f, facts.flags)]));
  L.push("", "## Held", "");
  if (held.length === 0) L.push("- Nothing held. [log n/a]");
  for (const f of held) L.push(`- \`${flagLabel(f, facts.flags)}\`: ${f.holdReason ?? "no reason logged"}. ${flagRef(f)}`);
  L.push("", "## Who did what", "", ...whoDidWhat(facts));
  L.push("", "## What went wrong", "", ...wrong(facts), "", "## Tonight's queue", "");
  const q = facts.queueLeft;
  if (q.flags.length === 0) L.push("- Queue is empty. [log n/a]");
  q.flags.forEach((flag, i) => L.push(`- \`${flag}\` ${ref(q.evidence[i] ? [q.evidence[i]!.line] : [])}`));
  return L.join("\n") + "\n";
}

/** Ask the model for one line per ready flag; failures and empty answers yield no prose. */
export async function writeProse(facts: NightFacts, askModel?: AskModel): Promise<Prose> {
  const prose: Prose = {};
  if (!askModel) return prose;
  for (const f of facts.flags.filter((x) => x.outcome === "ready")) {
    try {
      const line = (await askModel(`One sentence about removing flag ${f.flag}: ${f.linesRemoved} lines, ${f.retries} send-backs.`)).trim();
      if (line) prose[flagLabel(f, facts.flags)] = line.split("\n")[0]!;
    } catch {
      // prose is optional; the deterministic text stands alone
    }
  }
  return prose;
}

// ---- claim check ----

const NUM = /\d+(?:[.,]\d+)*/g;
const canon = (s: string): string => String(Number(s.replace(/,/g, "")));

function allowedNumbers(facts: NightFacts): Set<string> {
  const out = new Set<string>();
  const addNum = (s: string) => {
    const c = canon(s);
    if (c !== "NaN") out.add(c);
  };
  const walk = (v: unknown, key = ""): void => {
    if (typeof v === "number" && Number.isFinite(v)) {
      out.add(String(v));
      out.add(canon(v.toFixed(2)));
      if (key === "durationSec" || key === "totalWaitSec") {
        out.add(String(Math.floor(v / 3600)));
        out.add(String(Math.floor((v % 3600) / 60)));
        out.add(String(Math.round(v) % 60));
        out.add(String(Math.floor(Math.round(v) / 60)));
      }
    } else if (typeof v === "string") {
      for (const m of v.match(NUM) ?? []) addNum(m);
    } else if (Array.isArray(v)) {
      out.add(String(v.length));
      v.forEach((x) => walk(x));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, k);
    }
  };
  walk(facts);
  if (facts.nightEnd) {
    const end = new Date(facts.nightEnd.endAtIso);
    if (!Number.isNaN(end.getTime())) {
      out.add(String(end.getHours()));
      out.add(String(end.getMinutes()));
    }
  }
  out.add(String(facts.flags.length));
  out.add("1"); // singular counts such as "1 line" are grammar, not claims
  out.add("0");
  return out;
}

function allowedTokens(facts: NightFacts): Set<string> {
  const t = new Set<string>(facts.queueLeft.flags);
  for (const f of facts.flags) {
    t.add(f.flag);
    t.add(flagLabel(f, facts.flags));
    f.sendBacks.forEach((s) => s.sonarKeys.forEach((k) => t.add(k)));
  }
  return t;
}

function allowedUrls(facts: NightFacts): Set<string> {
  return new Set(facts.flags.flatMap((f) => (f.prUrl ? [f.prUrl] : [])));
}

function allowedKeys(facts: NightFacts): Set<string> {
  const keys = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") for (const m of v.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []) keys.add(m);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(facts);
  return keys;
}

/** Every number, PR url, issue key and backticked flag name must match a fact. */
export function checkClaims(markdown: string, facts: NightFacts): { ok: boolean; unmatched: string[] } {
  const unmatched: string[] = [];
  const numbers = allowedNumbers(facts);
  const tokens = allowedTokens(facts);
  const urls = allowedUrls(facts);
  const keys = allowedKeys(facts);
  const miss = (s: string) => {
    if (!unmatched.includes(s)) unmatched.push(s);
  };

  let rest = markdown;
  for (const m of rest.match(/https?:\/\/[^\s)>\]]+/g) ?? []) {
    const url = trimEndChars(m, ".,;");
    if (!urls.has(url)) miss(url);
  }
  rest = rest.replace(/https?:\/\/[^\s)>\]]+/g, " ");
  for (const m of rest.matchAll(/`([^`\n]+)`/g)) {
    if (!tokens.has(m[1]!)) miss(m[1]!);
  }
  rest = rest.replace(/`[^`\n]*`/g, " ");
  for (const m of rest.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []) {
    if (!keys.has(m)) miss(m);
  }
  rest = rest.replace(/\b[A-Z][A-Z0-9]*-\d+\b/g, " ");
  for (const m of rest.match(NUM) ?? []) {
    if (!numbers.has(canon(m))) miss(m);
  }
  return { ok: unmatched.length === 0, unmatched };
}

/** Cut prose lines that carry an unmatched claim; logs each cut as a claim_cut event. */
export function stripUnmatched(markdown: string, facts: NightFacts, log?: EditorLog): { markdown: string; cut: string[] } {
  const cut: string[] = [];
  const kept = markdown.split("\n").filter((line) => {
    if (!line.trimStart().startsWith(PROSE_PREFIX.trim() + " ")) return true;
    const r = checkClaims(line, facts);
    if (r.ok) return true;
    cut.push(line.trim());
    log?.write({ agent: "nightEditor", event: "claim_cut", data: { line: line.trim(), unmatched: r.unmatched } });
    return false;
  });
  return { markdown: kept.join("\n"), cut };
}

/** Render with prose, cut unmatched prose, and return the final text. */
export function renderChecked(facts: NightFacts, o: { prose?: Prose; log?: EditorLog } = {}): { markdown: string; cut: string[]; check: ReturnType<typeof checkClaims> } {
  const stripped = stripUnmatched(renderMarkdown(facts, o.prose ? { prose: o.prose } : {}), facts, o.log);
  return { ...stripped, check: checkClaims(stripped.markdown, facts) };
}
