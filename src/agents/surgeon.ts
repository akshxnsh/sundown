// Surgeon: removes ONE stale flag via Tirion on branch sundown/<flag>, then verifies with git.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { branchFor, resolveInside, safeFlagName, safeRef, safeSessionId } from "../validate.ts";
import type { SurgeryResult } from "../types.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { limitErrorFrom, runTirion as defaultRunTirion } from "../tools/tirion.ts";
import type { TirionOpts, TirionResult } from "../tools/tirion.ts";
import type { TargetAdapter } from "../targets/adapter.ts";
import { goAdapter } from "../targets/go.ts";
import { isGeneratedPath } from "../targets/glob.ts";
import { defaultRunner, REGENERATE_COMMIT } from "./court.ts";
import type { Runner } from "./court.ts";
import { throwIfStopped } from "../crew/stepAbort.ts";

export interface SurgeonOpts {
  repoDir: string;
  baseBranch: string;
  flag: string;
  flagFile: string;
  evidence: string[];
  lessons?: string[];
  retryReason?: string;
  timeoutSec?: number;
  log: { write: (e: any) => unknown };
  runTirion?: (o: TirionOpts) => Promise<TirionResult>;
  sessionFile?: string;
  adapter?: TargetAdapter;
  /** Branch prefix from the target's `pr.branchPrefix`; default "sundown/". */
  branchPrefix?: string;
  /** Runs the adapter's regenerate command (inside the container when set). Tests inject a fake. */
  runCommand?: Runner;
}

/** Returns the id only if it is a well-formed session id; otherwise undefined. */
function validSessionId(id: unknown): string | undefined {
  try {
    return typeof id === "string" ? safeSessionId(id) : undefined;
  } catch {
    return undefined;
  }
}

function git(repoDir: string, args: string[]): string {
  return execFileSync(GIT_BIN, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function gitOk(repoDir: string, args: string[]): boolean {
  try {
    git(repoDir, args);
    return true;
  } catch {
    return false;
  }
}

const MAX_COMMIT_FILE_BYTES = 1024 * 1024;

/** True for build output or tool state that must never be committed. */
export function isExcludedPath(path: string, sizeBytes?: number, adapter: TargetAdapter = goAdapter): boolean {
  const segs = path.replace(/\\/g, "/").split("/");
  if (segs.some((s) => s.startsWith(".tirion") || s === "_build")) return true;
  if (adapter.isBuildArtifact(path)) return true;
  return sizeBytes !== undefined && sizeBytes > MAX_COMMIT_FILE_BYTES;
}

/** Splits modified and untracked paths into those safe to commit and those to skip. */
function splitChanges(repoDir: string, adapter: TargetAdapter): { include: string[]; excluded: string[] } {
  const entries = git(repoDir, ["status", "--porcelain", "-z", "-uall"]).split("\0").filter(Boolean);
  const include: string[] = [];
  const excluded: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const status = e.slice(0, 2);
    const path = e.slice(3);
    if (status[0] === "R" || status[0] === "C") i++; // next entry is the rename source
    let size: number | undefined;
    try { size = statSync(join(repoDir, path)).size; } catch { /* deleted */ }
    (isExcludedPath(path, size, adapter) ? excluded : include).push(path);
  }
  return { include, excluded };
}

export function buildSurgeonPrompt(o: Pick<SurgeonOpts, "flag" | "flagFile" | "evidence" | "lessons" | "retryReason" | "adapter">): string {
  const adapter = o.adapter ?? goAdapter;
  const parts = [
    `Remove the feature flag \`${o.flag}\` (defined in ${o.flagFile}) from this codebase.`,
    "The flag has been ON for everyone, so KEEP the code path that runs when the flag is on and DELETE the code path that runs when it is off, delete the flag definition and its registration, and delete every helper, constant, import or fixture that only the removed path used.",
    `Do NOT edit any ${adapter.testFileHint} (a separate agent handles tests).`,
    adapter.forceFlagOnTests(o.flag),
    `Run \`${adapter.buildCommand().join(" ")}\` and fix compile errors in non-test files. Do not commit.`,
    ...(adapter.regenerateCommand()
      ? [`Do NOT hand-edit generated files; Sundown regenerates them afterwards with \`${adapter.regenerateCommand()!.join(" ")}\`.`]
      : []),
    `Evidence it is safe: ${o.evidence.join("; ")}.`,
  ];
  if (o.lessons?.length) parts.push(`Lessons from earlier flags: ${o.lessons.join("; ")}.`);
  let prompt = parts.join(" ");
  if (o.retryReason) {
    prompt += `\n\nREVIEWER FEEDBACK (exact):\n${o.retryReason}\n\nA reviewer sent this back; fix exactly this. Do not edit test files; if tests still reference code you remove, leave them as they are, a Test Medic fixes them next.`;
  }
  return prompt;
}

/** Why an existing local branch must be discarded, or undefined when it may be resumed. */
function staleBranchReason(repoDir: string, baseBranch: string, branch: string, sessionFile: string): string | undefined {
  if (!existsSync(sessionFile)) return "no saved session file for this flag";
  const subjects = git(repoDir, ["log", "--format=%s", `${baseBranch}..${branch}`, "--"]).split(/\r?\n/).filter(Boolean);
  const foreign = subjects.find((s) => !(s.startsWith("Remove stale feature flag ") || s === REGENERATE_COMMIT));
  if (foreign !== undefined) return `branch holds a commit not made by Surgeon/Regenerate: ${foreign}`;
  return undefined;
}

export async function runSurgeon(opts: SurgeonOpts): Promise<SurgeryResult> {
  const { repoDir, log } = opts;
  const adapter = opts.adapter ?? goAdapter;
  const flag = safeFlagName(opts.flag);
  const baseBranch = safeRef(opts.baseBranch);
  const branch = branchFor(flag, opts.branchPrefix);
  const runTirion = opts.runTirion ?? defaultRunTirion;
  const sessionDir = join(repoDir, ".git", "sundown");
  const sessionFile = resolveInside(sessionDir, opts.sessionFile ?? join(sessionDir, `${flag}.session.json`));
  const base = { agent: "surgeon" as const, flag };

  log.write({ ...base, event: "work_start", data: { branch, baseBranch } });

  // 1. Branch: create from base or reuse.
  if (gitOk(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) {
    // Reset only on a fresh start; a Court send-back (retryReason) must keep the branch and its commits.
    const reason = opts.retryReason === undefined ? staleBranchReason(repoDir, baseBranch, branch, sessionFile) : undefined;
    if (reason) {
      git(repoDir, ["checkout", "--", "."]);
      git(repoDir, ["clean", "-fd", "-e", ".gocache-tmp", "-e", ".tirion*"]);
      git(repoDir, ["switch", "--end-of-options", baseBranch]);
      git(repoDir, ["branch", "-D", "--end-of-options", branch]);
      rmSync(sessionFile, { force: true });
      log.write({ ...base, event: "branch_reset", data: { branch, reason } });
      git(repoDir, ["switch", "-c", branch, baseBranch]);
    } else {
      git(repoDir, ["switch", "--end-of-options", branch]);
    }
  } else {
    git(repoDir, ["switch", "-c", branch, baseBranch]);
  }

  // Restart rule: resume only if a session was saved and the branch has no commit for this flag yet.
  const commitsAhead = Number(git(repoDir, ["rev-list", "--count", `${baseBranch}..${branch}`, "--"]).trim());
  let resumeSessionId: string | undefined;
  if (existsSync(sessionFile) && commitsAhead === 0) {
    try {
      const saved = JSON.parse(readFileSync(sessionFile, "utf8"));
      resumeSessionId = validSessionId(saved?.sessionId);
    } catch { /* corrupt file: start fresh */ }
  }
  if (resumeSessionId) log.write({ ...base, event: "resume", data: { sessionId: resumeSessionId } });

  const prompt = buildSurgeonPrompt({ ...opts, adapter });
  const result = await runTirion({
    prompt,
    cwd: repoDir,
    timeoutSec: opts.timeoutSec,
    resumeSessionId,
    log,
    agent: "surgeon",
    flag,
    onSessionId: (id) => {
      mkdirSync(dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, JSON.stringify({ sessionId: id }));
    },
  });
  if (result.limited) throw limitErrorFrom(result); // before any git add/commit: no half edit is committed
  const tirionSessionId = validSessionId(result.sessionId) ?? resumeSessionId ?? "unknown";

  // 4. Verify with git, not Tirion's word.
  if (!result.ok) {
    log.write({ ...base, event: "tirion_not_ok", data: { outcomeStatus: result.outcomeStatus, exitCode: result.exitCode } });
  }
  const { include, excluded } = splitChanges(repoDir, adapter);
  for (const p of excluded) log.write({ ...base, event: "skip", data: { path: p, reason: "build output or tool state" } });
  throwIfStopped();
  if (include.length) git(repoDir, ["--literal-pathspecs", "add", "--", ...include]);
  const staged = include.length > 0 && !gitOk(repoDir, ["diff", "--cached", "--quiet"]);
  if (staged) {
    throwIfStopped();
    git(repoDir, [
      "-c", "user.name=Sundown",
      "-c", "user.email=sundown@users.noreply.github.com",
      "commit", "-m", `Remove stale feature flag ${flag}`, "-m", `Tirion session: ${tirionSessionId}`,
    ]);
  }
  // Regenerate generated files with the tool, never by hand, and commit them separately.
  const regen = adapter.regenerateCommand();
  if (regen && staged) {
    const image = adapter.containerImage;
    const r = await (opts.runCommand ?? defaultRunner)(regen, {
      cwd: repoDir,
      timeoutSec: opts.timeoutSec ?? 600,
      ...(image ? { container: { image, ...adapter.containerOpts } } : {}),
    });
    throwIfStopped(); // the command may have outlasted the step
    log.write({ ...base, event: "regenerate", data: { command: regen, exitCode: r.exitCode, timedOut: r.timedOut === true } });
    if (r.exitCode === 0) {
      const generated = splitChanges(repoDir, adapter).include.filter((p) => isGeneratedPath(adapter, p));
      if (generated.length) {
        throwIfStopped();
        git(repoDir, ["--literal-pathspecs", "add", "--", ...generated]);
        if (!gitOk(repoDir, ["diff", "--cached", "--quiet"])) {
          throwIfStopped();
          git(repoDir, ["-c", "user.name=Sundown", "-c", "user.email=sundown@users.noreply.github.com", "commit", "-m", REGENERATE_COMMIT]);
        }
      }
    }
  }
  const names = git(repoDir, ["diff", "--name-only", `${baseBranch}...${branch}`, "--"]).split(/\r?\n/).filter(Boolean);
  if (names.length === 0) {
    log.write({ ...base, event: "step_failed", data: { reason: "no changes", tirionOk: result.ok } });
    return { branch, tirionSessionId, filesChanged: [], linesRemoved: 0, linesAdded: 0, tirionOk: result.ok, noChanges: true };
  }

  let linesRemoved = 0;
  let linesAdded = 0;
  for (const line of git(repoDir, ["diff", "--numstat", `${baseBranch}...${branch}`, "--"]).split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t/.exec(line); // binary files show "-"
    if (m) {
      linesAdded += Number(m[1]);
      linesRemoved += Number(m[2]);
    }
  }

  const out: SurgeryResult = { branch, tirionSessionId, filesChanged: names, linesRemoved, linesAdded, tirionOk: result.ok };
  // Log only explicitly chosen fields.
  log.write({ ...base, event: "step_result", data: { ...out } });
  return out;
}
