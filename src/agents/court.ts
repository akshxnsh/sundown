// Court checks 1 to 3: boundaries, build, behaviour (see docs/PLAN.md).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { CourtVerdict } from "../types.ts";
import type { Sonar } from "../tools/sonar.ts";
import { safeFlagName, safeRef, safeSessionId } from "../validate.ts";
import { isDocsLike } from "../scout/baseline.ts";
import { cutMiddle, headTailLines, parseFileLineCol, trimEndChars } from "../text.ts";
import { resolveExecutable, TASKKILL_BIN } from "../tools/bins.ts";
import { dockerCommand, dockerExec } from "../tools/godocker.ts";
import type { ContainerOpts, DockerExec } from "../tools/godocker.ts";
import { stepSignal } from "../crew/stepAbort.ts";
import type { ModuleRun, TargetAdapter } from "../targets/adapter.ts";
import { goAdapter } from "../targets/go.ts";
import { isGeneratedPath } from "../targets/glob.ts";
import type { CheckMemo } from "./checkMemo.ts";
import { defaultGitRun, diffNameOnly } from "../tools/git.ts";
import type { GitRun } from "../tools/git.ts";

export type Check = CourtVerdict["checks"][number];

export interface RunResult {
  exitCode: number | null;
  output: string; // stdout + stderr combined
  timedOut?: boolean;
  /** Docker was not available, so the result says nothing about the code. */
  infra?: boolean;
}
export interface RunOpts {
  cwd: string;
  timeoutSec: number;
  /** When set, the command runs inside this container image. */
  container?: ContainerOpts;
}
export type Runner = (cmd: string[], opts: RunOpts) => Promise<RunResult>;

/** Run options for a command that belongs to the adapter's toolchain. */
export function adapterRun(adapter: TargetAdapter, cwd: string, timeoutSec: number): RunOpts {
  const image = adapter.containerImage;
  return { cwd, timeoutSec, ...(image ? { container: { image, ...adapter.containerOpts } } : {}) };
}

/** Kills the process tree; resolves once the kill itself (taskkill on Windows) has finished. */
function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  try {
    if (process.platform === "win32") {
      const killer = spawn(TASKKILL_BIN, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      return new Promise((resolve) => {
        killer.on("error", () => resolve());
        killer.on("close", () => resolve());
      });
    }
    process.kill(-pid, "SIGKILL");
  } catch { /* already gone */ }
  return Promise.resolve();
}

/** A command that has not really ended: its process has not closed, or a kill is still under way. */
interface LiveCommand {
  kill(): void;
  ended: Promise<void>;
}

/** Every runner's commands, so a stopped step's leftovers can be awaited before the tree is touched. */
const liveCommands = new Set<LiveCommand>();

/**
 * Kills every command still alive and resolves only when each has exited and its `docker kill` has finished.
 * A command that will not die is killed again every `retryMs`; `warn` is called once after `warnAfterMs`.
 */
export async function killLiveCommands(o: { warn?: (alive: number) => void; warnAfterMs?: number; retryMs?: number } = {}): Promise<void> {
  const started = Date.now();
  let warned = false;
  while (liveCommands.size > 0) {
    const pending = [...liveCommands];
    for (const command of pending) command.kill();
    const gone = new AbortController();
    await Promise.race([Promise.all(pending.map((c) => c.ended)), abortableSleep(o.retryMs ?? 1000, gone.signal)]);
    gone.abort();
    if (!warned && liveCommands.size > 0 && Date.now() - started >= (o.warnAfterMs ?? 60_000)) {
      warned = true;
      o.warn?.(liveCommands.size);
    }
  }
}

export const NO_DOCKER = "Docker was not available";
const DOCKER_POLL_MS = 30_000;
const DOCKER_WAIT_MS = 15 * 60_000;

export interface RunnerDeps {
  spawn?: typeof spawn;
  docker?: DockerExec;
  /** Waits `ms`, or less when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/**
 * Runner over real processes: a timeout or a stopped step kills the whole process tree, and a stopped step starts none.
 * A container is also killed by name (killing the `docker run` client leaves it running), and a failure while the daemon
 * is down is retried once it is back.
 */
export function createRunner(deps: RunnerDeps = {}): Runner {
  const start = deps.spawn ?? spawn;
  const docker = deps.docker ?? dockerExec;
  const sleep = deps.sleep ?? abortableSleep;
  const now = deps.now ?? Date.now;
  const dockerUp = async () => (await docker(["info"])).exitCode === 0;

  const once = (argv: string[], cwd: string, timeoutSec: number, name?: string, signal?: AbortSignal): Promise<RunResult> =>
    new Promise((resolve) => {
      let output = "";
      let timedOut = false;
      let done = false;
      let stopped = false;
      let closed = false;
      let killing: Promise<void> | undefined; // the `docker kill` under way
      let killFailed = false;
      const treeKills: Promise<void>[] = [];
      const child = start(resolveExecutable(argv[0]!), argv.slice(1), {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const dockerKill = (container: string) =>
        (killing ??= docker(["kill", container])
          .then((r) => void (killFailed = r.exitCode !== 0), () => void (killFailed = true))
          .finally(() => (killing = undefined)));
      const kill = () => {
        if (closed) return;
        if (name) void dockerKill(name);
        // Windows reuses the pid of an exited process, so taskkill must not be aimed at one.
        const exited = child.exitCode != null || child.signalCode != null;
        if (process.platform !== "win32" || !exited) treeKills.push(killTree(child.pid));
      };
      /** A failed `docker kill` usually means the container is already gone; make sure, and kill again if not. */
      const containerGone = async (container: string) => {
        while (killFailed) {
          const ps = await docker(["ps", "-q", "--filter", `name=${container}`]);
          if (ps.exitCode === 0 && ps.output.trim() === "") return;
          await sleep(1000);
          await dockerKill(container);
        }
      };
      const command: LiveCommand = {
        kill,
        ended: new Promise<void>((ended) => child.on("close", () => ended())).then(async () => {
          closed = true;
          await Promise.all(treeKills);
          await killing;
          if (name) await containerGone(name);
          liveCommands.delete(command);
        }),
      };
      liveCommands.add(command);
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        // Do not return while `docker kill` is still under way: the container may still be writing to the repo.
        void Promise.resolve(killing).finally(() => resolve({ exitCode: code, output, timedOut }));
      };
      const stop = () => {
        if (done || stopped) return;
        stopped = true;
        kill();
        setTimeout(() => finish(null), 2000).unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutSec * 1000);
      signal?.addEventListener("abort", stop);
      child.stdout!.setEncoding("utf8");
      child.stderr!.setEncoding("utf8");
      child.stdout!.on("data", (c: string) => (output += c));
      child.stderr!.on("data", (c: string) => (output += c));
      child.on("error", (e) => {
        output += `spawn error: ${e.message}\n`;
        finish(-1);
      });
      child.on("close", (code) => finish(code));
    });

  /** Polls until the daemon answers; false after 15 minutes or when the step is stopped. */
  const waitForDocker = async (signal?: AbortSignal): Promise<boolean> => {
    const deadline = now() + DOCKER_WAIT_MS;
    while (now() < deadline && !signal?.aborted) {
      await sleep(DOCKER_POLL_MS, signal);
      if (!signal?.aborted && (await dockerUp())) return true;
    }
    return false;
  };

  return async (cmd, { cwd, timeoutSec, container }) => {
    const signal = stepSignal();
    const notStarted = (): RunResult => ({ exitCode: -1, output: "not started: the step was stopped\n" });
    if (!container) return signal?.aborted ? notStarted() : once(cmd, cwd, timeoutSec, undefined, signal);
    const attempt = async (): Promise<RunResult> => {
      if (signal?.aborted) return notStarted();
      let argv: string[];
      try {
        argv = dockerCommand(container, cwd, cmd);
      } catch (e) {
        return { exitCode: -1, output: `docker mode error: ${(e as Error).message}\n` };
      }
      return once(argv, cwd, timeoutSec, argv[argv.indexOf("--name") + 1], signal);
    };
    const daemonLost = async (r: RunResult) => r.exitCode !== 0 && !r.timedOut && !signal?.aborted && !(await dockerUp());
    const unavailable = (r: RunResult): RunResult => ({ ...r, infra: true, output: `${r.output}\n${NO_DOCKER}\n` });

    const first = await attempt();
    if (!(await daemonLost(first))) return first;
    if (!(await waitForDocker(signal))) return unavailable(first);
    const again = await attempt();
    return (await daemonLost(again)) ? unavailable(again) : again;
  };
}

/** Default runner: real processes and the real docker CLI. */
export const defaultRunner: Runner = createRunner();

/** The adapter's module groups for `units`; one root group when it has none. */
export function moduleRunsOf(adapter: TargetAdapter, repoDir: string, units: string[]): ModuleRun[] {
  const runs = adapter.moduleRuns?.(repoDir, units) ?? [];
  return runs.length ? runs : [{ dir: "", units, wrap: (cmd) => cmd }];
}

function lastLines(text: string, n = 40): string {
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  return lines.slice(-n).join("\n");
}

const toPosix = (p: string) => p.replace(/\\/g, "/");

/** Compatibility re-export: the default (Go) adapter's test file rule. */
export const isTestFile = (path: string): boolean => goAdapter.isTestFile(path);

/** Compatibility re-export: the default (Go) adapter's unit mapping. */
export const touchedPackages = (changed: string[]): string[] => goAdapter.unitsFor(changed);

async function gitLines(repoDir: string, args: string[], runner: Runner = defaultRunner): Promise<{ ok: boolean; lines: string[]; output: string }> {
  const r = await runner(["git", "-C", repoDir, ...args], { cwd: repoDir, timeoutSec: 60 });
  return {
    ok: r.exitCode === 0,
    lines: r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    output: r.output,
  };
}

export async function changedFiles(repoDir: string, baseRef: string, branch: string): Promise<{ ok: boolean; files: string[]; error?: string }> {
  let range: string;
  try {
    range = `${safeRef(baseRef)}...${safeRef(branch)}`;
  } catch (e) {
    return { ok: false, files: [], error: (e as Error).message };
  }
  const r = await gitLines(repoDir, ["diff", "--name-only", range, "--"]);
  return r.ok ? { ok: true, files: r.lines } : { ok: false, files: [], error: lastLines(r.output) };
}

/** Subject of the commit that holds regenerated files. */
export const REGENERATE_COMMIT = "Regenerate";

/** Generated files touched by any commit in the range other than a "Regenerate" commit. */
async function handEditedGenerated(o: { repoDir: string; baseRef: string; branch: string }, isGen: (f: string) => boolean): Promise<string[]> {
  const log = await gitLines(o.repoDir, ["log", "--format=%H%x09%s", `${safeRef(o.baseRef)}..${safeRef(o.branch)}`, "--"]);
  if (!log.ok) return [`(git log failed: ${lastLines(log.output, 5)})`];
  const bad = new Set<string>();
  for (const line of log.lines) {
    const tab = line.indexOf("\t");
    const sha = line.slice(0, tab);
    if (line.slice(tab + 1) === REGENERATE_COMMIT) continue;
    const files = await gitLines(o.repoDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]);
    for (const f of files.lines.filter(isGen)) bad.add(f);
  }
  return [...bad];
}

export async function checkBoundaries(o: {
  repoDir: string;
  baseRef: string;
  branch: string;
  role: "surgeon" | "testMedic";
  adapter?: TargetAdapter;
  /** Extra generated-file globs (config generatedPaths) on top of the adapter's own. */
  generatedPaths?: string[];
}): Promise<Check> {
  const name = "boundaries" as const;
  const adapter = o.adapter ?? goAdapter;
  const d = await changedFiles(o.repoDir, o.baseRef, o.branch);
  if (!d.ok) return { name, passed: false, detail: `git diff failed: ${d.error}` };
  if (d.files.length === 0) return { name, passed: false, detail: "no changes" };
  const isGen = (f: string) => isGeneratedPath(adapter, f, o.generatedPaths);
  const offending = d.files.filter((f) => (o.role === "surgeon" ? adapter.isTestFile(f) : !adapter.isTestFile(f)));
  if (offending.length) {
    const why = o.role === "surgeon" ? "surgeon may not touch test files" : "testMedic may touch only test files";
    return { name, passed: false, detail: `${why}: ${offending.join(", ")}` };
  }
  if (o.role === "surgeon") {
    // Generated files may be in the diff only through a "Regenerate" commit made by running the regenerate command.
    const generated = d.files.filter(isGen);
    if (generated.length) {
      const handEdited = adapter.regenerateCommand() === null ? generated : await handEditedGenerated(o, isGen);
      if (handEdited.length) {
        return {
          name,
          passed: false,
          detail: `hand-edited generated files (surgeon must run the regenerate command and commit its output in a commit named "${REGENERATE_COMMIT}"): ${handEdited.join(", ")}`,
        };
      }
    }
  }
  return { name, passed: true, detail: `${d.files.length} file(s) changed, all allowed for ${o.role}` };
}

/** Subject prefix of the commit the Test Medic makes ("Update tests for removed flag <flag>"). */
export const TEST_MEDIC_COMMIT_PREFIX = "Update tests for removed flag";

/**
 * Boundaries per commit range: the Surgeon role on base...<last commit that is not a Test Medic commit>,
 * the testMedic role on the Test Medic commits after it. Returns one combined check and the ref the
 * Surgeon's work ends at (the branch itself when there are no Test Medic commits).
 */
export async function checkBranchBoundaries(o: {
  repoDir: string;
  baseRef: string;
  branch: string;
  adapter?: TargetAdapter;
  runner?: Runner;
  generatedPaths?: string[];
}): Promise<{ check: Check; surgeonRef: string }> {
  const name = "boundaries" as const;
  let range: string;
  try {
    range = `${safeRef(o.baseRef)}..${safeRef(o.branch)}`;
  } catch (e) {
    return { check: { name, passed: false, detail: (e as Error).message }, surgeonRef: o.branch };
  }
  const log = await gitLines(o.repoDir, ["log", "--format=%H%x09%s", range, "--"], o.runner);
  if (!log.ok) return { check: { name, passed: false, detail: `git log failed: ${lastLines(log.output, 5)}` }, surgeonRef: o.branch };
  // Newest first.
  const commits = log.lines.map((l) => {
    const tab = l.indexOf("\t");
    return { sha: l.slice(0, tab), subject: l.slice(tab + 1) };
  });
  const isMedic = (c: { subject: string }) => c.subject.startsWith(TEST_MEDIC_COMMIT_PREFIX);
  const surgeonRef = commits.some(isMedic) ? (commits.find((c) => !isMedic(c))?.sha ?? o.baseRef) : o.branch;
  const common = { repoDir: o.repoDir, adapter: o.adapter, generatedPaths: o.generatedPaths };
  const surgeon = await checkBoundaries({ ...common, baseRef: o.baseRef, branch: surgeonRef, role: "surgeon" });
  if (surgeonRef === o.branch) return { check: surgeon, surgeonRef };
  if (!surgeon.passed) return { check: surgeon, surgeonRef };
  const medic = await checkBoundaries({ ...common, baseRef: surgeonRef, branch: o.branch, role: "testMedic" });
  return {
    check: { ...medic, detail: `${surgeon.detail}; testMedic commits: ${medic.detail}` },
    surgeonRef,
  };
}

export async function checkBuild(o: {
  repoDir: string;
  command?: string[];
  timeoutSec?: number;
  runner?: Runner;
  adapter?: TargetAdapter;
}): Promise<Check> {
  const name = "build" as const;
  const adapter = o.adapter ?? goAdapter;
  const cmd = o.command ?? adapter.buildCommand();
  const r = await (o.runner ?? defaultRunner)(cmd, adapterRun(adapter, o.repoDir, o.timeoutSec ?? adapter.buildTimeoutSec ?? 300));
  if (r.exitCode === 0) return { name, passed: true, detail: `${cmd.join(" ")} ok` };
  if (r.infra) return { name, passed: false, infra: true, detail: `${NO_DOCKER}\n${headTailLines(r.output, 25)}` };
  const prefix = r.timedOut ? "timed out\n" : "";
  return { name, passed: false, detail: prefix + headTailLines(r.output, 25) };
}

/** "./internal/foo:TestBar" -> { pkg: "./internal/foo", test: "TestBar" } */
function parseBaseline(s: string): { pkg: string; test: string } | undefined {
  const i = s.lastIndexOf(":");
  if (i <= 0 || i === s.length - 1) return undefined;
  const test = s.slice(i + 1).split("/")[0]!; // subtests run with their parent
  return { pkg: s.slice(0, i), test };
}

/** First failure message of each failing test: lines after a "--- FAIL"/"FAIL"/"✗"/"not ok" header up to the next header. */
function firstFailureMessages(output: string): string {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const isHeader = (l: string) => /^\s*(--- FAIL|FAIL\b|not ok\b|✖|×|✗)/.test(l);
  for (let i = 0; i < lines.length; i++) {
    if (!isHeader(lines[i]!)) continue;
    const block = [lines[i]!.trim()];
    for (let j = i + 1; j < lines.length && !isHeader(lines[j]!) && block.length < 4; j++) {
      if (lines[j]!.trim()) block.push(lines[j]!.trim());
    }
    out.push(block.join(" | "));
  }
  return out.join("\n");
}

export async function checkBehaviour(o: {
  repoDir: string;
  baselineTests: string[];
  /** Units (packages or test files) touched by the change. */
  units?: string[];
  /** Older name for `units`. */
  touchedPackages?: string[];
  runner?: Runner;
  timeoutSec?: number;
  adapter?: TargetAdapter;
  /** Another heavy check runs at the same time: a timeout is then reported as infra. */
  contended?: boolean;
}): Promise<Check> {
  const name = "behaviour" as const;
  const adapter = o.adapter ?? goAdapter;
  const touchedUnits = o.units ?? o.touchedPackages ?? [];
  const runner = o.runner ?? defaultRunner;
  const timeoutSec = o.timeoutSec ?? 600;
  const byPkg = new Map<string, Set<string>>();
  const bad: string[] = [];
  for (const b of o.baselineTests) {
    const p = parseBaseline(b);
    if (!p) { bad.push(b); continue; }
    (byPkg.get(p.pkg) ?? byPkg.set(p.pkg, new Set()).get(p.pkg)!).add(p.test);
  }
  if (bad.length) return { name, passed: false, detail: `malformed baseline test entries: ${bad.join(", ")}` };
  const badPkgs: string[] = [];
  for (const pkg of [...byPkg.keys(), ...touchedUnits]) {
    try { adapter.validateUnit(pkg); } catch { badPkgs.push(pkg); }
  }
  if (badPkgs.length) return { name, passed: false, detail: `invalid test units: ${[...new Set(badPkgs)].join(", ")}` };

  const runs: { label: string; cmd: string[]; expect?: string[] }[] = [];
  for (const [pkg, tests] of byPkg) {
    for (const m of moduleRunsOf(adapter, o.repoDir, [pkg])) {
      runs.push({
        label: `baseline ${pkg}`,
        cmd: m.wrap(adapter.testCommand({ units: m.units, names: [...tests] })),
        expect: [...tests],
      });
    }
  }
  const touched = [...new Set(touchedUnits)];
  if (touched.length) {
    for (const m of moduleRunsOf(adapter, o.repoDir, touched)) {
      runs.push({ label: "touched units", cmd: m.wrap(adapter.testCommand({ units: m.units })) });
    }
  }
  if (!runs.length) return { name, passed: true, detail: "no tests to run" };

  const failures: string[] = [];
  const extra: string[] = [];
  let timedOut = false;
  const messages: string[] = [];
  const untested = new Set<string>();
  for (const run of runs) {
    const r = await runner(run.cmd, adapterRun(adapter, o.repoDir, timeoutSec));
    if (!run.expect) {
      for (const u of adapter.untestedUnits?.(o.repoDir, touched, r.output) ?? []) untested.add(u);
    }
    if (r.exitCode === 0) {
      if (run.expect) {
        if (adapter.noTestsRan(r.output)) extra.push(`${run.label}: no tests to run`);
        const passed = new Set(adapter.parseTestResults(r.output));
        for (const t of run.expect) {
          if (!passed.has(t)) extra.push(`${run.label}: baseline test ${t} did not run`);
        }
      }
      continue;
    }
    if (r.infra) return { name, passed: false, infra: true, detail: `${run.label}: ${NO_DOCKER}\n${headTailLines(r.output, 25)}` };
    const fails = adapter.parseTestFailures(r.output);
    if (r.timedOut) { timedOut = true; extra.push(`${run.label}: timed out`); }
    else if (fails.length) {
      failures.push(...fails.map((t) => `${t} (${run.label})`));
      messages.push(`${run.label}: ${cutMiddle(firstFailureMessages(r.output), 1500)}`);
    }
    else extra.push(`${run.label}: failed\n${headTailLines(r.output, 25)}`);
  }
  const bare = untested.size ? `compiled, no tests there: ${[...untested].join(", ")}` : "";
  const listed = untested.size ? { untested: [...untested] } : {};
  if (!failures.length && !extra.length) return { name, passed: true, detail: `${runs.length} test run(s) passed${bare ? `; ${bare}` : ""}`, ...listed };
  const parts: string[] = [];
  if (failures.length) parts.push(`failing tests: ${[...new Set(failures)].join(", ")}`);
  if (failures.length) parts.push(...messages.filter((m) => m.trim().length > 0));
  parts.push(...extra);
  if (bare) parts.push(bare);
  // A timeout under contention says nothing about the code: infra, never a pass and never the Surgeon's fault.
  const contention = o.contended === true && timedOut && !failures.length;
  return { name, passed: false, ...(contention ? { infra: true } : {}), detail: parts.join("\n"), ...listed };
}

export interface Checks123Opts {
  repoDir: string;
  baseRef: string;
  branch: string;
  role: "surgeon" | "testMedic";
  baselineTests: string[];
  buildCommand?: string[];
  runner?: Runner;
  timeoutSec?: number;
  adapter?: TargetAdapter;
  generatedPaths?: string[];
  /** Dependency mode: build and behaviour run even when boundaries failed (behaviour still needs a passing build). */
  independent?: boolean;
  /** Remembers passed build and behaviour results for an unchanged tree. */
  memo?: CheckMemo;
  /** Git runner for the carry-forward diff; default runs git in repoDir. */
  git?: GitRun;
  /** Called once the build has passed (or been reused), before behaviour starts. */
  onBuildPassed?: () => void;
  /** Another heavy check runs at the same time: a behaviour timeout is then infra, not a failure. */
  contended?: boolean;
}

/** Runs boundaries, build, behaviour in order; stops at the first failure. */
export async function runChecks123(o: Checks123Opts): Promise<Check[]> {
  const checks: Check[] = [];
  const b = await checkBoundaries(o);
  checks.push(b);
  if (!b.passed && !o.independent) return checks;

  const adapter = o.adapter ?? goAdapter;
  const buildCmd = o.buildCommand ?? adapter.buildCommand();
  const runBuild = () => checkBuild({ repoDir: o.repoDir, command: o.buildCommand, timeoutSec: o.timeoutSec, runner: o.runner, adapter: o.adapter });
  const bu = o.memo
    ? await o.memo.run("build", buildCmd, runBuild, {
      // Only when every file Test Medic changed is a test file; an unreadable diff means rebuild.
      carryForward: o.role === "testMedic" && adapter.buildCoversTests === false
        ? async (from, to) => {
          const files = await diffNameOnly(o.git ?? defaultGitRun(o.repoDir), from, to);
          return files !== undefined && files.every((f) => adapter.isTestFile(f));
        }
        : false,
    })
    : await runBuild();
  checks.push(bu);
  if (!bu.passed) return checks;
  o.onBuildPassed?.();

  const d = await changedFiles(o.repoDir, o.baseRef, o.branch);
  const units = adapter.unitsFor(d.files);
  const runBehaviour = () => checkBehaviour({
    repoDir: o.repoDir,
    baselineTests: o.baselineTests,
    units,
    runner: o.runner,
    adapter: o.adapter,
    timeoutSec: o.timeoutSec,
    contended: o.contended,
  });
  checks.push(o.memo ? await o.memo.run("behaviour", { units, baselineTests: o.baselineTests }, runBehaviour) : await runBehaviour());
  return checks;
}

interface Finding { file: string; line: string; message: string }

/** `dir` is where the tool ran: its relative paths are made repo-relative. */
function parseFindings(output: string, repoDir: string, dir: string): Finding[] {
  const root = trimEndChars(toPosix(repoDir), "/") + "/";
  const out: Finding[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = parseFileLineCol(raw.trim());
    if (!m) continue;
    let file = toPosix(m.file).replace(/^\.\//, "");
    if (file.startsWith(root)) file = file.slice(root.length);
    else if (dir && !posix.isAbsolute(file) && !/^[A-Za-z]:/.test(file)) file = posix.join(dir, file);
    out.push({ file, line: m.line, message: m.message.trim() });
  }
  return out;
}

/** Check 4: dead code the change left behind. Only findings in changed files that the base does not have count. */
export async function checkLeftovers(o: {
  repoDir: string;
  baseRef: string;
  branch: string;
  adapter?: TargetAdapter;
  runner?: Runner;
  timeoutSec?: number;
  /** Base-side findings by (base sha, unit set); shared across rounds and flags so the base worktree runs once per key. */
  baseCache?: Map<string, Set<string>>;
}): Promise<Check> {
  const name = "leftovers" as const;
  const adapter = o.adapter ?? goAdapter;
  const runner = o.runner ?? defaultRunner;
  const timeoutSec = o.timeoutSec ?? 300;
  const d = await changedFiles(o.repoDir, o.baseRef, o.branch);
  if (!d.ok) return { name, passed: false, detail: `git diff failed: ${d.error}` };
  const units = adapter.unitsFor(d.files);
  if (adapter.deadCodeCommand(units) === null) return { name, passed: true, detail: "no dead-code tool for this adapter" };
  const infra = (why: string): Check => ({ name, passed: false, infra: true, detail: `dead-code tool did not run: ${why}` });
  const failedToRun = (r: RunResult, f: Finding[]) => r.infra === true || r.timedOut === true || (r.exitCode !== 0 && r.exitCode !== 1 && f.length === 0);

  const modules = moduleRunsOf(adapter, o.repoDir, units);
  const deadCode = (m: ModuleRun) => m.wrap(adapter.deadCodeCommand(m.units)!);
  const found: Finding[] = [];
  for (const m of modules) {
    const r = await runner(deadCode(m), adapterRun(adapter, o.repoDir, timeoutSec));
    const f = parseFindings(r.output, o.repoDir, m.dir);
    if (failedToRun(r, f)) return infra(r.timedOut ? "timed out" : lastLines(r.output, 10));
    found.push(...f);
  }
  const changed = new Set(d.files.map(toPosix));
  const mine = found.filter((f) => changed.has(f.file));
  if (!mine.length) return { name, passed: true, detail: "no leftovers" };

  let base = new Set<string>();
  let cacheKey: string | undefined;
  if (o.baseCache) {
    const rp = await gitLines(o.repoDir, ["rev-parse", safeRef(o.baseRef)]);
    const sha = rp.lines[0] ?? "";
    const nested = modules.map((m) => m.dir).filter(Boolean).join("\u0001");
    if (rp.ok && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) cacheKey = `${sha}\u0000${[...new Set(units)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("\u0001")}\u0000${nested}`;
  }
  const cached = cacheKey ? o.baseCache!.get(cacheKey) : undefined;
  if (cached) {
    base = cached;
  } else {
    let wt: string | undefined;
    let added = false;
    try {
      wt = mkdtempSync(join(tmpdir(), "sundown-base-"));
      const add = await gitLines(o.repoDir, ["worktree", "add", "--detach", wt, safeRef(o.baseRef)]);
      if (!add.ok) return infra(`git worktree add failed: ${lastLines(add.output, 5)}`);
      added = true;
      for (const m of modules) {
        if (m.dir && !existsSync(join(wt, m.dir))) continue; // new module: the base has no findings for it
        const br = await runner(deadCode(m), adapterRun(adapter, wt, timeoutSec));
        const bf = parseFindings(br.output, wt, m.dir);
        if (failedToRun(br, bf)) return infra(`on base: ${br.timedOut ? "timed out" : lastLines(br.output, 10)}`);
        for (const f of bf) base.add(`${f.file}\u0000${f.message}`);
      }
      if (cacheKey) o.baseCache!.set(cacheKey, base);
    } catch (e) {
      return infra((e as Error).message);
    } finally {
      if (added) await gitLines(o.repoDir, ["worktree", "remove", "--force", wt!]);
      if (wt) rmSync(wt, { recursive: true, force: true });
      if (added) await gitLines(o.repoDir, ["worktree", "prune"]);
    }
  }
  const fresh = mine.filter((f) => !base.has(`${f.file}\u0000${f.message}`));
  if (!fresh.length) return { name, passed: true, detail: "no new leftovers" };
  const lines = fresh.slice(0, 30).map((f) => `${f.file}:${f.line} ${f.message}`);
  const more = fresh.length > 30 ? `\n(+${fresh.length - 30} more)` : "";
  return { name, passed: false, detail: lines.join("\n") + more };
}

const CHANGELOG_RE = /(^|\/)(changelog|changes|history|news|releases?)([._-][^/]*)?$/i;

/** Check 4b: the flag name no longer appears (whole word) anywhere on the branch, except in generated, docs-like and changelog files. */
export async function checkFlagGone(o: {
  repoDir: string;
  baseRef: string;
  branch: string;
  flag: string;
  generatedPaths?: string[];
  adapter?: TargetAdapter;
  runner?: Runner;
  /** "nonTest" ignores files the adapter calls test files (cheap early look); default "all". */
  scope?: "all" | "nonTest";
}): Promise<Check> {
  const name = "flagGone" as const;
  const adapter = o.adapter ?? goAdapter;
  let branch: string;
  let flag: string;
  try {
    branch = safeRef(o.branch);
    flag = safeFlagName(o.flag);
  } catch (e) {
    return { name, passed: false, infra: true, detail: `flag check did not run: ${(e as Error).message}` };
  }
  const r = await (o.runner ?? defaultRunner)(["git", "-C", o.repoDir, "grep", "-n", "-I", "-F", "-w", "-e", flag, branch, "--"], { cwd: o.repoDir, timeoutSec: 60 });
  // git grep exits 0 with matches, 1 with none; anything else did not run.
  if (r.timedOut || (r.exitCode !== 0 && r.exitCode !== 1)) {
    return { name, passed: false, infra: true, detail: `git grep failed: ${r.timedOut ? "timed out" : lastLines(r.output, 5)}` };
  }
  const prefix = `${branch}:`;
  const hits: string[] = [];
  for (const line of r.output.split(/\r?\n/)) {
    const rest = line.startsWith(prefix) ? line.slice(prefix.length) : line;
    const m = /^(.+?):(\d+):/.exec(rest);
    if (!m) continue;
    const file = toPosix(m[1]!);
    if (isGeneratedPath(adapter, file, o.generatedPaths) || isDocsLike(file) || CHANGELOG_RE.test(file)) continue;
    if (o.scope === "nonTest" && adapter.isTestFile(file)) continue;
    hits.push(`${file}:${m[2]}`);
  }
  if (!hits.length) return { name, passed: true, detail: `no references to ${flag}` };
  const more = hits.length > 30 ? `, (+${hits.length - 30} more)` : "";
  return { name, passed: false, detail: `still references ${flag}: ${hits.slice(0, 30).join(", ")}${more}` };
}

/** Check 4c: Test Medic may fix tests but not weaken them (assertions and test declarations removed vs added). */
export async function checkTestIntegrity(o: {
  repoDir: string;
  baseRef: string;
  branch: string;
  adapter?: TargetAdapter;
  runner?: Runner;
  /** Max net assertions removed (default 3). */
  maxNetRemoved?: number;
  /** Max test declarations removed (default 1). */
  maxTestsRemoved?: number;
}): Promise<Check> {
  const name = "testIntegrity" as const;
  const adapter = o.adapter ?? goAdapter;
  const maxNet = o.maxNetRemoved ?? 3;
  const maxTests = o.maxTestsRemoved ?? 1;
  let range: string;
  try {
    range = `${safeRef(o.baseRef)}...${safeRef(o.branch)}`;
  } catch (e) {
    return { name, passed: false, infra: true, detail: `test integrity check did not run: ${(e as Error).message}` };
  }
  const names = await gitLines(o.repoDir, ["diff", "--name-only", range, "--"], o.runner);
  if (!names.ok) return { name, passed: false, infra: true, detail: `git diff failed: ${lastLines(names.output, 5)}` };
  const tests = names.lines.filter((f) => adapter.isTestFile(f));
  if (!tests.length) return { name, passed: true, detail: "no test files changed" };
  const r = await (o.runner ?? defaultRunner)(["git", "-C", o.repoDir, "diff", "--unified=0", range, "--", ...tests], { cwd: o.repoDir, timeoutSec: 60 });
  if (r.exitCode !== 0) return { name, passed: false, infra: true, detail: `git diff failed: ${lastLines(r.output, 5)}` };
  const assertRe = adapter.assertionPattern;
  const declRe = adapter.testDeclPattern;
  let removed = 0, added = 0, declRemoved = 0, declAdded = 0;
  const weakened = new Set<string>();
  const perFile = new Map<string, number>();
  let file = "";
  let inHeader = false;
  for (const line of r.output.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) { inHeader = true; continue; }
    if (line.startsWith("@@")) { inHeader = false; continue; }
    if (inHeader) {
      if (line.startsWith("+++ b/")) file = line.slice(6);
      continue;
    }
    const sign = line.charAt(0);
    if (sign !== "-" && sign !== "+") continue;
    const body = line.slice(1);
    const delta = sign === "-" ? 1 : -1;
    if (assertRe?.test(body)) {
      if (sign === "-") removed++; else added++;
      perFile.set(file, (perFile.get(file) ?? 0) + delta);
    }
    if (declRe?.test(body)) {
      if (sign === "-") declRemoved++; else declAdded++;
    }
  }
  for (const [f, n] of perFile) if (n > 0) weakened.add(f);
  const netDecl = Math.max(0, declRemoved - declAdded);
  const counts = `${removed} removed, ${added} added; ${declRemoved} tests removed, ${declAdded} added`;
  if (removed - added <= maxNet && declRemoved <= maxTests && netDecl <= maxTests) return { name, passed: true, detail: counts };
  const where = weakened.size ? weakened : new Set(tests);
  return {
    name,
    passed: false,
    detail: `test change weakens coverage: ${removed} assertions removed, ${added} added; ${declRemoved} tests removed (${counts}) in ${[...where].join(", ")}`,
  };
}

/** Default SonarQube wait when no timeout is given (per-target sonarWaitSec overrides). */
export const DEFAULT_SONAR_WAIT_SEC = 1200;

/** Check 5: SonarQube gate on the PR. Only an OK gate passes; PENDING after timeout holds the flag. */
export async function checkSonar(o: { sonar: Sonar; prNumber: number; headSha: string; timeoutSec?: number }): Promise<Check> {
  const name = "sonar" as const;
  const gate = await o.sonar.waitForGate(o.prNumber, { headSha: o.headSha, timeoutSec: o.timeoutSec ?? DEFAULT_SONAR_WAIT_SEC });
  const seen = { sonarStatus: gate.status, ...(gate.timedOut ? { timedOut: true } : {}) };
  if (gate.status === "OK") return { name, passed: true, detail: "quality gate OK", ...seen };
  if (gate.status === "ERROR") {
    const failed = gate.conditions.filter((c) => c.status !== "OK");
    const issues = await o.sonar.getPullRequestIssues(o.prNumber);
    const lines = [
      "quality gate ERROR",
      ...failed.map((c) => `condition ${c.metric}: ${c.status}${c.actual !== undefined ? ` (actual ${c.actual})` : ""}`),
      ...issues.map((i) => `${i.key}: ${i.message}`),
    ];
    return { name, passed: false, detail: lines.join("\n"), sonarIssueKeys: issues.map((i) => i.key), ...seen };
  }
  // PENDING, UNAVAILABLE and NONE are not the surgeon's fault.
  return { name, passed: false, infra: true, detail: gate.status === "PENDING" ? "no gate result" : `gate status ${gate.status}: no gate result`, ...seen };
}

/** Markdown PR description (see docs/PLAN.md "Trust and verification"). */
export function buildPrBody(o: {
  flag: string;
  evidence: string[];
  filesChanged: string[];
  linesRemoved: number;
  linesAdded: number;
  testsKept: string[];
  testsChanged: string[];
  gate: string;
  retries: number;
  tirionSessionId: string;
  /** Raw changed paths plus the adapter; enables the "How to review" facts. */
  review?: ReviewFacts;
  /** Text added after the standard sections (and the review section), before the footer and marker. */
  tail?: string;
  /** `pr.bodyFooter` from the target config. */
  bodyFooter?: string;
  /** Adds the hidden re-run marker as the last line. */
  runId?: string;
  /** Court outcome so far; picks the tests heading. Missing counts as pending. */
  outcome?: "pending" | "ready" | "held";
}): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- none");
  const out = [
    ...basePrBodyLines(o, list),
    ...howToReviewLines(o),
  ];
  let text = out.join("\n");
  if (o.tail) text += o.tail;
  if (o.bodyFooter) text += `\n${o.bodyFooter}\n`;
  if (o.runId !== undefined) text += `\n<!-- sundown: flag=${safeFlagName(o.flag)} run=${safeSessionId(o.runId)} -->\n`;
  return text;
}

/** `repoDir` lets the test command be given per module. */
interface ReviewFacts { adapter: TargetAdapter; changedPaths: string[]; generatedPaths?: string[]; repoDir?: string }

/** One "Run the tests" line per module, with the cd for a nested one. */
function runTestsLines(r: ReviewFacts, units: string[]): string[] {
  const modules = r.repoDir === undefined ? [{ dir: "", units }] : moduleRunsOf(r.adapter, r.repoDir, units);
  return modules.map((m) => {
    const cmd = r.adapter.testCommand({ units: m.units }).join(" ");
    return `- Run the tests: \`${m.dir ? `cd ${m.dir} && GOWORK=off ${cmd}` : cmd}\``;
  });
}

/** Deterministic "## How to review" lines from facts only; empty when there are none. */
function howToReviewLines(o: { flag: string; evidence: string[]; review?: ReviewFacts }): string[] {
  const r = o.review;
  if (!r) return [];
  const flagFile = /^(.*):\d+$/.exec(o.evidence[0] ?? "")?.[1];
  const generated = r.changedPaths.filter((p) => isGeneratedPath(r.adapter, p, r.generatedPaths));
  const tests = r.changedPaths.filter((p) => r.adapter.isTestFile(p));
  const sites = r.changedPaths.filter((p) => p !== flagFile && !generated.includes(p) && !tests.includes(p) && !isDocsLike(p) && !r.adapter.isBuildArtifact(p));
  const units = r.changedPaths.length ? r.adapter.unitsFor(r.changedPaths) : [];
  const lines: string[] = [];
  if (sites.length) lines.push(`- Read sites removed: ${sites.length} (${sites.map((s) => `\`${s}\``).join(", ")})`);
  if (generated.length) lines.push(`- Generated files regenerated: ${generated.map((s) => `\`${s}\``).join(", ")}`);
  if (tests.length) lines.push(`- Test files changed: ${tests.map((s) => `\`${s}\``).join(", ")}`);
  if (units.length) lines.push(...runTestsLines(r, units));
  if (o.evidence.some((e) => /\bon by default\b/i.test(e))) {
    lines.push("- This flag was on by default, so behaviour on the default path is unchanged by construction; the off path is deleted.");
  }
  return lines.length ? ["## How to review", "", ...lines, ""] : [];
}

function testsHeading(outcome: "pending" | "ready" | "held" | undefined): string {
  if (outcome === "ready") return "Tests passing with the flag on, before and after";
  if (outcome === "held") return "Tests passing with the flag on before the change (not confirmed after it: Court held this pull request)";
  return "Tests passing with the flag on before the change (Court has not finished)";
}

function basePrBodyLines(o: Parameters<typeof buildPrBody>[0], list: (xs: string[]) => string): string[] {
  return [
    "**Sundown never merges. A person must review this pull request before it is merged.**",
    "",
    `## Flag removed: \`${o.flag}\``,
    "",
    "## Evidence",
    list(o.evidence),
    "",
    "## Size",
    `Lines removed: ${o.linesRemoved}, lines added: ${o.linesAdded}`,
    "",
    "## Files touched",
    list(o.filesChanged),
    "",
    `## ${testsHeading(o.outcome)}`,
    list(o.testsKept),
    "",
    "## Tests changed",
    list(o.testsChanged),
    "",
    "## SonarQube gate",
    o.gate,
    "",
    "## Retries",
    String(o.retries),
    "",
    "## Tirion session",
    o.tirionSessionId,
    "",
  ];
}

/** Final verdict: ready if all passed; retry with a concrete reason while attempts remain; else held. */
export function decideVerdict(o: { checks: Check[]; attempt: number; maxRetries?: number }): CourtVerdict {
  const maxRetries = o.maxRetries ?? 2;
  // Skipped checks are not failures of their own: the check they depend on carries the reason.
  const failed = o.checks.filter((c) => !c.passed && !c.skipped);
  if (o.checks.every((c) => c.passed)) return { outcome: "ready", attempt: o.attempt, checks: o.checks };
  if (failed.every((c) => c.infra)) {
    return { outcome: "held", attempt: o.attempt, checks: o.checks, reasonForSurgeon: "SonarQube result unavailable" };
  }
  if (o.attempt > maxRetries) return { outcome: "held", attempt: o.attempt, checks: o.checks };
  const reason = failed
    .map((c) => {
      const keys = c.sonarIssueKeys?.length ? `\nSonarQube issue keys: ${c.sonarIssueKeys.join(", ")}` : "";
      return `Check "${c.name}" failed: ${c.detail}${keys}`;
    })
    .join("\n\n");
  return { outcome: "retry", attempt: o.attempt, checks: o.checks, reasonForSurgeon: reason };
}
