// Test Medic: fixes tests broken by Surgeon's flag removal via Tirion, test files only, then verifies with git.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { branchFor, resolveInside, safeFlagName, safeSessionId } from "../validate.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { limitErrorFrom, runTirion as defaultRunTirion } from "../tools/tirion.ts";
import type { TirionOpts, TirionResult } from "../tools/tirion.ts";
import type { TargetAdapter } from "../targets/adapter.ts";
import { goAdapter } from "../targets/go.ts";
import { isExcludedPath } from "./surgeon.ts";

export interface TestMedicOpts {
  repoDir: string;
  flag: string;
  failureOutput: string;
  timeoutSec?: number;
  log: { write: (e: any) => unknown };
  runTirion?: (o: TirionOpts) => Promise<TirionResult>;
  sessionFile?: string;
  adapter?: TargetAdapter;
  /** Branch prefix from the target's `pr.branchPrefix`; default "sundown/". */
  branchPrefix?: string;
}

export interface TestMedicResult {
  branch: string;
  filesChanged: string[];
  linesRemoved: number;
  linesAdded: number;
  tirionSessionId: string;
  tirionOk: boolean;
  noChanges: boolean;
  /** One line per changed test, from Tirion's final reply (max 800 chars). */
  summary: string;
}

export const MAX_FAILURE_CHARS = 6000;
export const MAX_SUMMARY_CHARS = 800;
const MAX_FLAG_LINES_CHARS = 2000;

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  "g",
);

/** Strips ANSI codes, keeps the last 6000 chars, and keeps earlier lines that name the flag. */
export function boundFailureOutput(output: string, flag: string): string {
  const clean = output.replace(ANSI_RE, "");
  if (clean.length <= MAX_FAILURE_CHARS) return clean;
  const tail = clean.slice(-MAX_FAILURE_CHARS);
  const head = clean.slice(0, clean.length - MAX_FAILURE_CHARS);
  let kept = "";
  for (const line of head.split(/\r?\n/)) {
    if (!line.includes(flag)) continue;
    const next = `${kept}${line.slice(0, 300)}\n`;
    if (next.length > MAX_FLAG_LINES_CHARS) break;
    kept = next;
  }
  return `${kept ? `[earlier lines naming ${flag}]\n${kept}` : ""}[truncated]\n${tail}`;
}

export function summaryFrom(finalText: unknown): string {
  return typeof finalText === "string" ? finalText.trim().slice(0, MAX_SUMMARY_CHARS) : "";
}

function validSessionId(id: unknown): string | undefined {
  try {
    return typeof id === "string" ? safeSessionId(id) : undefined;
  } catch {
    return undefined;
  }
}

function git(repoDir: string, args: string[]): string {
  return execFileSync(GIT_BIN, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

function gitOk(repoDir: string, args: string[]): boolean {
  try {
    git(repoDir, args);
    return true;
  } catch {
    return false;
  }
}

const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);

export function buildTestMedicPrompt(o: Pick<TestMedicOpts, "flag" | "failureOutput" | "adapter">): string {
  const failure = boundFailureOutput(o.failureOutput, o.flag);
  const adapter = o.adapter ?? goAdapter;
  return [
    `Surgeon removed the feature flag \`${o.flag}\` from this codebase, keeping the behaviour when the flag is on.`,
    `The tests now fail to build or run, as shown here:\n${failure}\n`,
    `Edit ONLY test files (any ${adapter.testFileHint}) so the tests no longer reference the removed flag.`,
    adapter.forceFlagOnTests(o.flag),
    "Keep the \"flag on\" behaviour as the only tested path. Do not weaken or delete assertions.",
    "If a test only existed to cover the flag-off path, remove just that case.",
    "Prefer deleting only the assertion or case that checked the flag-off path, never a whole test that also covers the flag-on path.",
    "In your final reply list one line per test you changed, in the form `<test name>: <what changed>`.",
    "Do not touch non-test files. Do not commit.",
  ].join(" ");
}

/** Changed paths in the working tree: tracked changes plus untracked files. */
/** Paths from `git status` that are safe to commit, and those excluded by Surgeon's rule. */
function commitablePaths(repoDir: string, adapter: TargetAdapter): { include: string[]; excluded: string[] } {
  const entries = git(repoDir, ["status", "--porcelain", "-z", "-uall"]).split("\0").filter(Boolean);
  const include: string[] = [];
  const excluded: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const path = e.slice(3);
    if (e[0] === "R" || e[0] === "C") i++;
    let size: number | undefined;
    try { size = statSync(join(repoDir, path)).size; } catch { /* deleted */ }
    (isExcludedPath(path, size, adapter) ? excluded : include).push(path);
  }
  return { include, excluded };
}

function dirtyFiles(repoDir: string): { tracked: string[]; untracked: string[] } {
  const tracked = lines(git(repoDir, ["diff", "--name-only", "HEAD", "--"]));
  const untracked = lines(git(repoDir, ["ls-files", "--others", "--exclude-standard"]));
  return { tracked, untracked };
}

export async function runTestMedic(opts: TestMedicOpts): Promise<TestMedicResult> {
  const { repoDir, log } = opts;
  const adapter = opts.adapter ?? goAdapter;
  const flag = safeFlagName(opts.flag);
  const branch = branchFor(flag, opts.branchPrefix);
  const runTirion = opts.runTirion ?? defaultRunTirion;
  const sessionDir = join(repoDir, ".git", "sundown");
  const sessionFile = resolveInside(sessionDir, opts.sessionFile ?? join(sessionDir, `${flag}.testmedic.session.json`));
  const base = { agent: "testMedic" as const, flag };

  log.write({ ...base, event: "work_start", data: { branch } });

  if (!gitOk(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) {
    log.write({ ...base, event: "step_failed", data: { reason: "branch missing", branch } });
    throw new Error(`Test Medic needs existing branch ${branch}`);
  }
  git(repoDir, ["switch", "--end-of-options", branch]);

  // Resume only if a session was saved by an earlier run that did not get to commit.
  let resumeSessionId: string | undefined;
  if (existsSync(sessionFile)) {
    try {
      resumeSessionId = validSessionId(JSON.parse(readFileSync(sessionFile, "utf8"))?.sessionId);
    } catch { /* corrupt file: start fresh */ }
  }
  if (resumeSessionId) log.write({ ...base, event: "resume", data: { sessionId: resumeSessionId } });

  const result = await runTirion({
    prompt: buildTestMedicPrompt({ flag, failureOutput: opts.failureOutput, adapter }),
    cwd: repoDir,
    timeoutSec: opts.timeoutSec,
    resumeSessionId,
    log,
    agent: "testMedic",
    flag,
    onSessionId: (id) => {
      mkdirSync(dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, JSON.stringify({ sessionId: id }));
    },
  });
  if (result.limited) throw limitErrorFrom(result); // before any git add/commit
  const tirionSessionId = validSessionId(result.sessionId) ?? resumeSessionId ?? "unknown";
  // Keep the saved session only when Tirion was cut off by an error: the retry should resume it.
  const dropSession = () => { if (result.ok) rmSync(sessionFile, { force: true }); };
  const summary = summaryFrom(result.finalText);
  if (summary) log.write({ ...base, event: "testMedic_summary", data: { summary } });

  // Verify with git: revert anything that is not a test file.
  const { tracked, untracked } = dirtyFiles(repoDir);
  const breaches = [...tracked, ...untracked].filter((f) => !adapter.isTestFile(f));
  for (const f of breaches) {
    if (tracked.includes(f)) git(repoDir, ["checkout", "--", f]);
    else rmSync(resolveInside(repoDir, join(repoDir, f)), { force: true });
  }
  if (breaches.length) log.write({ ...base, event: "boundary_breach", data: { files: breaches } });

  const out = { branch, tirionSessionId, tirionOk: result.ok };
  const { include, excluded } = commitablePaths(repoDir, adapter);
  if (excluded.length) log.write({ ...base, event: "excluded_paths", data: { files: excluded } });
  if (include.length === 0) {
    dropSession();
    log.write({ ...base, event: "step_result", data: { ...out, filesChanged: [], noChanges: true } });
    return { ...out, filesChanged: [], linesRemoved: 0, linesAdded: 0, noChanges: true, summary };
  }

  git(repoDir, ["add", "--", ...include]);
  git(repoDir, [
    "-c", "user.name=Sundown",
    "-c", "user.email=sundown@users.noreply.github.com",
    "commit", "-m", `Update tests for removed flag ${flag}`, "-m", `Tirion session: ${tirionSessionId}`,
  ]);
  dropSession();

  const filesChanged = lines(git(repoDir, ["diff", "--name-only", "HEAD~1", "HEAD", "--"]));
  let linesRemoved = 0;
  let linesAdded = 0;
  for (const line of git(repoDir, ["diff", "--numstat", "HEAD~1", "HEAD", "--"]).split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) {
      linesAdded += Number(m[1]);
      linesRemoved += Number(m[2]);
    }
  }
  const res: TestMedicResult = { ...out, filesChanged, linesRemoved, linesAdded, noChanges: false, summary };
  log.write({ ...base, event: "step_result", data: res });
  return res;
}
