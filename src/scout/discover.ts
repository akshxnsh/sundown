// Scout part 1: rules-based discovery of feature flags that are on by default.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { TargetConfig } from "../targets/config.ts";
import { matchesGlob } from "../targets/glob.ts";
import { resolveInside } from "../validate.ts";
import { gitFirstSeen } from "./gitAge.ts";

export interface Candidate {
  name: string;
  file: string;
  line: number;
  stage?: string;
  ageDays?: number;
  /** Owning team from the registry entry (Grafana `Owner:`), when present. */
  owner?: string;
}

type Detector = (text: string, file: string) => Candidate[];

const DAY_MS = 86_400_000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Grafana-style registry.go: `{ Name: "x", Stage: FeatureStageGeneralAvailability, Expression: "true" }`. */
const registryGo: Detector = (text, file) => {
  // Blank comments (same length, newlines kept) so offsets and line numbers stay valid.
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  const clean = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|`[^`]*`/g, (s) => (s[0] === "/" ? blank(s) : s));
  type Frame = { start: number; kids: Array<[number, number]> };
  const stack: Frame[] = [];
  const out: Candidate[] = [];
  // Strings may contain braces; skip over them while scanning.
  const tokRe = /"(?:\\.|[^"\\\n])*"|`[^`]*`|[{}]/g;
  for (let t = tokRe.exec(clean); t; t = tokRe.exec(clean)) {
    const tok = t[0];
    if (tok === "{") {
      stack.push({ start: t.index, kids: [] });
    } else if (tok === "}") {
      const f = stack.pop();
      if (!f) continue;
      stack[stack.length - 1]?.kids.push([f.start, t.index + 1]);
      // Entry body with nested brace groups (e.g. Generate{...}) blanked out.
      let body = "";
      let pos = f.start + 1;
      for (const [a, b] of f.kids) {
        body += clean.slice(pos, a) + " ";
        pos = b;
      }
      body += clean.slice(pos, t.index);
      const name = /\bName:\s*"([^"]+)"/.exec(body);
      const stage = /\bStage:\s*(?:\w+\.)?FeatureStage(\w+)/.exec(body);
      const expr = /\bExpression:\s*"([^"]*)"/.exec(body);
      if (!name || !stage || !expr) continue;
      if (expr[1] !== "true" || stage[1] !== "GeneralAvailability") continue;
      // Offset in body differs from text once kids are collapsed; locate the name in the original span.
      const span = clean.slice(f.start, t.index);
      const at = f.start + (new RegExp(`\\bName:\\s*"${name[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).exec(span)?.index ?? 0);
      const owner = /\bOwner:\s*([\w.]+)/.exec(body);
      out.push({ name: name[1]!, file, line: lineOf(text, at), stage: stage[1]!, ...(owner ? { owner: owner[1]! } : {}) });
    }
  }
  return out.sort((a, b) => a.line - b.line);
};

/** Mattermost-style feature_flags.go: struct fields set to true in SetDefaults. */
const setDefaultsGo: Detector = (text, file) => {
  const struct = /type\s+FeatureFlags\s+struct\s*\{([^}]*)\}/.exec(text);
  if (!struct) return [];
  const bodyStart = struct.index + struct[0].indexOf("{") + 1;
  const fields = new Map<string, number>();
  const fieldRe = /^[ \t]*([A-Za-z_]\w*)[ \t]+\S+/gm;
  for (let f = fieldRe.exec(struct[1]!); f; f = fieldRe.exec(struct[1]!)) {
    fields.set(f[1]!, lineOf(text, bodyStart + f.index));
  }
  const fn = /func\s*\(\s*\w+\s+\*?FeatureFlags\s*\)\s*SetDefaults\s*\(\s*\)\s*\{/.exec(text);
  if (!fn) return [];
  const rest = text.slice(fn.index + fn[0].length);
  const end = rest.search(/^\}/m);
  const body = end < 0 ? rest : rest.slice(0, end);
  const out: Candidate[] = [];
  const setRe = /\b\w+\.(\w+)\s*=\s*true\b/g;
  for (let s = setRe.exec(body); s; s = setRe.exec(body)) {
    const line = fields.get(s[1]!);
    if (line !== undefined && !out.some((c) => c.name === s[1])) out.push({ name: s[1]!, file, line });
  }
  return out;
};

function pickDetector(onByDefault: string): Detector {
  if (onByDefault.includes('Expression: "true"')) return registryGo;
  if (onByDefault.includes("SetDefaults")) return setDefaultsGo;
  throw new Error(`unknown onByDefault style: ${JSON.stringify(onByDefault)}; known: registryGo (Expression: "true"), setDefaultsGo (SetDefaults)`);
}

function walk(root: string, dir: string, out: string[]) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, join(dir, e.name), out);
    } else if (e.isFile()) {
      out.push(relative(root, join(dir, e.name)).replace(/\\/g, "/"));
    }
  }
}

function expandGlobs(repoDir: string, globs: string[]): string[] {
  const files = new Set<string>();
  let all: string[] | null = null;
  for (const g of globs) {
    if (!/[*?]/.test(g)) {
      resolveInside(repoDir, g);
      files.add(g.replace(/\\/g, "/"));
      continue;
    }
    if (!all) {
      all = [];
      walk(repoDir, resolveInside(repoDir, "."), all);
    }
    for (const f of all) if (matchesGlob(f, [g])) files.add(f);
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

function splitCsv(line: string): string[] {
  return line.split(",").map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
}

function headerName(h: string): string {
  return h.replace(/^#\s*/, "").toLowerCase();
}

/** Map flag name -> first-commit date from a CSV with a header row. Empty when unusable. */
function readAges(path: string, read: (p: string) => string): Map<string, Date> {
  const ages = new Map<string, Date>();
  let text: string;
  try {
    text = read(path);
  } catch {
    return ages;
  }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return ages;
  const header = splitCsv(lines[0]!).map(headerName);
  const nameCol = header.findIndex((h) => h === "name" || h === "flag" || h === "flag_name" || h === "flagname");
  const dateCol = header.findIndex((h) => /first[_\s-]?commit/.test(h) || h === "created");
  if (nameCol < 0 || dateCol < 0) return ages;
  for (const l of lines.slice(1)) {
    const cols = splitCsv(l);
    const d = new Date(cols[dateCol] ?? "");
    const prev = ages.get(cols[nameCol] ?? "");
    if (cols[nameCol] && !Number.isNaN(d.getTime()) && (!prev || d < prev)) ages.set(cols[nameCol]!, d);
  }
  return ages;
}

const GIT_AGE_RE = /^git(\s+log)?(:.+)?$/i;

export function discoverFlags(o: {
  repoDir: string;
  target: TargetConfig;
  readFile?: (p: string) => string;
  now?: Date;
  gitAges?: typeof gitFirstSeen;
}): Candidate[] {
  const read = o.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const detect = pickDetector(o.target.flagDiscovery.onByDefault);
  const now = o.now ?? new Date();
  const src = o.target.flagDiscovery.ageSource.trim();
  const isCsv = src.toLowerCase().endsWith(".csv");
  const gitMatch = isCsv ? null : GIT_AGE_RE.exec(src);
  let ages = isCsv ? readAges(resolveInside(o.repoDir, src), read) : new Map<string, Date>();

  const out: Candidate[] = [];
  for (const file of expandGlobs(o.repoDir, o.target.flagDiscovery.globs)) {
    const text = read(resolveInside(o.repoDir, file));
    for (const c of detect(text, file)) {
      out.push(c);
    }
  }
  if (gitMatch) {
    const spec = gitMatch[2]?.slice(1).trim();
    const pathspecs = spec ? [spec] : o.target.flagDiscovery.globs;
    ages = (o.gitAges ?? gitFirstSeen)(o.repoDir, out.map((c) => c.name), pathspecs);
  }
  for (const c of out) {
    const first = ages.get(c.name);
    if (first) c.ageDays = Math.max(0, Math.floor((now.getTime() - first.getTime()) / DAY_MS));
  }
  return out;
}
