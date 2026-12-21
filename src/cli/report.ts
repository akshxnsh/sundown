// Morning Report CLI: run log in, night.json + index.html + slack.txt out, then runs/index.html. No network, nothing is sent.
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readLogLines } from "../editor/facts.ts";
import { buildNightJson } from "../report/nightJson.ts";
import type { NightJson } from "../report/nightJson.ts";
import { renderIndex, renderReport, renderSlack } from "../report/render.ts";
import { resolveInside, safeRef } from "../validate.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TEMPLATE = fileURLToPath(new URL("../report/report-template.html", import.meta.url));

export interface ReportResult {
  ok: boolean;
  files: string[];
  error?: string;
}

function nightDate(logPath: string, firstTs?: string): string {
  const dir = basename(dirname(logPath));
  if (DATE_RE.test(dir)) return dir;
  const d = firstTs?.slice(0, 10) ?? "";
  if (DATE_RE.test(d)) return d;
  throw new Error("cannot determine the night's date from the log path or its first event");
}

function writeRunsIndex(runsRoot: string): string {
  const nights: { date: string; status: string; ready: number; held: number; href: string }[] = [];
  for (const d of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = join(runsRoot, d.name, "night.json");
    if (!existsSync(f)) continue;
    try {
      const n = JSON.parse(readFileSync(f, "utf8")) as NightJson;
      nights.push({ date: n.date ?? d.name, status: n.status, ready: n.tiles.prsReady, held: n.tiles.held, href: `${d.name}/index.html` });
    } catch {
      // an unreadable night.json is left out of the index
    }
  }
  const file = join(runsRoot, "index.html");
  writeFileSync(file, renderIndex(nights));
  return file;
}

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Text after `prefix` (trimmed), or undefined when absent, empty, or spanning several lines. */
function afterPrefix(text: string, prefix: string): string | undefined {
  if (!text.startsWith(prefix)) return undefined;
  const rest = text.slice(prefix.length);
  if (rest.length === 0 || /[\n\r\u2028\u2029]/.test(rest)) return undefined;
  return rest.trim();
}

function readTrim(file: string): string {
  return readFileSync(file, "utf8").trim();
}

/** The git directory: `.git` itself, or the target of a worktree's `gitdir:` pointer file. */
function gitDirOf(cwd: string): string {
  const dot = resolveInside(cwd, ".git");
  if (statSync(dot).isDirectory()) return dot;
  const target = afterPrefix(readTrim(dot), "gitdir:");
  if (target === undefined) throw new Error("unrecognised .git file");
  return resolve(cwd, target);
}

function refFromPacked(commonDir: string, ref: string): string | undefined {
  const packed = join(commonDir, "packed-refs");
  if (!existsSync(packed)) return undefined;
  for (const line of readFileSync(packed, "utf8").split(/\r?\n/)) {
    if (line.startsWith("#") || line.startsWith("^")) continue;
    const [sha, name] = line.split(" ");
    if (name === ref && sha !== undefined) return sha;
  }
  return undefined;
}

/** The 7-character git commit of the working tree read from `.git` without spawning git; undefined when not recorded. */
export function gitCommit(cwd: string): string | undefined {
  try {
    const gitDir = gitDirOf(cwd);
    const commonFile = join(gitDir, "commondir");
    const commonDir = existsSync(commonFile) ? resolve(gitDir, readTrim(commonFile)) : gitDir;
    const head = readTrim(join(gitDir, "HEAD"));
    let sha: string | undefined = head;
    const refName = afterPrefix(head, "ref:");
    if (refName !== undefined) {
      const name = safeRef(refName);
      const candidates = [resolveInside(commonDir, name), resolveInside(gitDir, name)];
      const file = candidates.find((f) => existsSync(f) && statSync(f).isFile());
      sha = file ? readTrim(file) : refFromPacked(commonDir, name);
    }
    return sha !== undefined && SHA_RE.test(sha) ? sha.slice(0, 7) : undefined;
  } catch {
    return undefined;
  }
}

export function runReport(a: { log: string; out?: string; reportUrl?: string; cwd?: string; commit?: (cwd: string) => string | null | undefined }): ReportResult {
  const cwd = a.cwd ?? process.cwd();
  const logPath = resolveInside(cwd, a.log);
  if (!logPath.endsWith(".jsonl") || !existsSync(logPath) || !statSync(logPath).isFile()) {
    return { ok: false, files: [], error: "--log must be an existing .jsonl file" };
  }
  const outDir = resolveInside(cwd, a.out ?? dirname(logPath));
  const lines = readLogLines(logPath, cwd);
  const date = nightDate(logPath, lines[0]?.event.ts);
  const runsRoot = dirname(outDir);
  const config = join(cwd, "sundown.targets.yml");
  const night = buildNightJson(lines, {
    version: (a.commit ?? gitCommit)(cwd) ?? "not recorded",
    date,
    rawLog: relative(outDir, logPath).split("\\").join("/"),
    ...(existsSync(config) ? { configPath: "sundown.targets.yml" } : {}),
  });

  mkdirSync(outDir, { recursive: true });
  const files = [join(outDir, "night.json"), join(outDir, "index.html"), join(outDir, "slack.txt")];
  writeFileSync(files[0]!, JSON.stringify(night, null, 2) + "\n");
  writeFileSync(files[1]!, renderReport(night, readFileSync(TEMPLATE, "utf8")));
  writeFileSync(files[2]!, renderSlack(night, a.reportUrl ?? "index.html"));
  files.push(writeRunsIndex(runsRoot));
  return { ok: true, files };
}

function main(): number {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { log: { type: "string" }, out: { type: "string" }, "report-url": { type: "string" } },
    allowPositionals: false,
    strict: true,
  });
  if (!values.log) throw new Error("missing required --log");
  const r = runReport({ log: values.log, ...(values.out ? { out: values.out } : {}), ...(values["report-url"] ? { reportUrl: values["report-url"] } : {}) });
  console.log(JSON.stringify(r.ok ? { ok: true, files: r.files } : { ok: false, files: [], error: r.error }));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(main());
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    process.exit(1);
  }
}
