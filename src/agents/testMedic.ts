// Test Medic: fixes tests broken by Surgeon's flag removal via Tirion, test files only, then verifies with git.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveInside, safeBranch, safeFlagName, safeSessionId } from "../validate.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { limitErrorFrom, runTirion as defaultRunTirion } from "../tools/tirion.ts";
import type { TirionOpts, TirionResult } from "../tools/tirion.ts";
import type { TargetAdapter } from "../targets/adapter.ts";
import { goAdapter } from "../targets/go.ts";

export interface TestMedicOpts {
  repoDir: string;
  flag: string;
  failureOutput: string;
  timeoutSec?: number;
  log: { write: (e: any) => unknown };
  runTirion?: (o: TirionOpts) => Promise<TirionResult>;
  sessionFile?: string;
  adapter?: TargetAdapter;
}

export interface TestMedicResult {
  branch: string;
  filesChanged: string[];
  linesRemoved: number;
  linesAdded: number;
  tirionSessionId: string;
  tirionOk: boolean;
  noChanges: boolean;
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
  const adapter = o.adapter ?? goAdapter;
  return [
    `Surgeon removed the feature flag \`${o.flag}\` from this codebase, keeping the behaviour when the flag is on.`,
    `The tests now fail to build or run, as shown here:\n${o.failureOutput}\n`,
    `Edit ONLY test files (any ${adapter.testFileHint}) so the tests no longer reference the removed flag.`,
    adapter.forceFlagOnTests(o.flag),
    "Keep the \"flag on\" behaviour as the only tested path. Do not weaken or delete assertions.",
    "If a test only existed to cover the flag-off path, remove just that case.",
    "Do not touch non-test files. Do not commit.",
  ].join(" ");
}

/** Changed paths in the working tree: tracked changes plus untracked files. */
function dirtyFiles(repoDir: string): { tracked: string[]; untracked: string[] } {
  const tracked = lines(git(repoDir, ["diff", "--name-only", "HEAD", "--"]));
  const untracked = lines(git(repoDir, ["ls-files", "--others", "--exclude-standard"]));
  return { tracked, untracked };
}

export async function runTestMedic(opts: TestMedicOpts): Promise<TestMedicResult> {
  const { repoDir, log } = opts;
  const adapter = opts.adapter ?? goAdapter;
  const flag = safeFlagName(opts.flag);
  const branch = safeBranch(`sundown/${flag}`);
  const runTirion = opts.runTirion ?? defaultRunTirion;
  const sessionDir = join(repoDir, ".git", "sundown");
  const sessionFile = resolveInside(sessionDir, opts.sessionFile ?? join(sessionDir, `${flag}.testmedic.session.json`));
  const base = { agent: "testMedic" as const, flag };

  log.write({ ...base, event: "step_start", data: { branch } });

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

  // Verify with git: revert anything that is not a test file.
  const { tracked, untracked } = dirtyFiles(repoDir);
  const breaches = [...tracked, ...untracked].filter((f) => !adapter.isTestFile(f));
  for (const f of breaches) {
    if (tracked.includes(f)) git(repoDir, ["checkout", "--", f]);
    else rmSync(resolveInside(repoDir, join(repoDir, f)), { force: true });
  }
  if (breaches.length) log.write({ ...base, event: "boundary_breach", data: { files: breaches } });

  const out = { branch, tirionSessionId, tirionOk: result.ok };
  if (git(repoDir, ["status", "--porcelain"]).trim() === "") {
    log.write({ ...base, event: "step_done", data: { ...out, filesChanged: [], noChanges: true } });
    return { ...out, filesChanged: [], linesRemoved: 0, linesAdded: 0, noChanges: true };
  }

  git(repoDir, ["add", "-A"]);
  git(repoDir, [
    "-c", "user.name=Sundown",
    "-c", "user.email=sundown@users.noreply.github.com",
    "commit", "-m", `Update tests for removed flag ${flag}`, "-m", `Tirion session: ${tirionSessionId}`,
  ]);
  rmSync(sessionFile, { force: true });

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
  const res: TestMedicResult = { ...out, filesChanged, linesRemoved, linesAdded, noChanges: false };
  log.write({ ...base, event: "step_done", data: res });
  return res;
}
