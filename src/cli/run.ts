// Run entry:
//   node src/cli/run.ts start --target <name> [--flags N] [--budget USD] [--run-id id] [--schedule "HH:MM"] [--skip-preflight]
//   node src/cli/run.ts start --night [--until HH:MM] [--night-file path]   (repo list and end time from sundown.night.yml)
//   node src/cli/run.ts resume --run-id id
// `start` runs the real preflight first (skipped by SUNDOWN_FAKE=1 or --skip-preflight); on failure it prints
// {"ok":false,"error":"preflight failed: ..."} and exits 2 before creating any run directory: exit 2 from start means "do not retry".
// `resume` never runs preflight.
// Never prompts. Prints one JSON line (counts only). Exit code 0 when the run finished (held flags are not failures).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { runSurgeon } from "../agents/surgeon.ts";
import { runTestMedic } from "../agents/testMedic.ts";
import { runCourtLoop, verdictLogData } from "../agents/courtLoop.ts";
import type { CourtState } from "../agents/courtLoop.ts";
import type { CourtStepDeps } from "../agents/courtSteps.ts";
import type { Check } from "../agents/court.ts";
import { createCheckMemo } from "../agents/checkMemo.ts";
import { defaultGitRun } from "../tools/git.ts";
import { TEST_MEDIC_COMMIT_PREFIX, buildPrBody, checkBranchBoundaries, checkFlagGone, checkLeftovers, checkSonar, checkTestIntegrity, killLiveCommands, runChecks123 } from "../agents/court.ts";
import { writeReason } from "../agents/reason.ts";
import { defineSundownCrew, handoffLog } from "../crew/crew.ts";
import type { SundownCrew } from "../crew/crew.ts";
import type { OmegaRunExtras } from "../crew/omega.ts";
import type { NewLogEvent } from "../log.ts";
import { startHeartbeat } from "../crew/heartbeat.ts";
import { appendLesson, loadLessons } from "../crew/lessons.ts";
import { ALL_OFF, loadOmegaSwitches } from "../crew/omegaConfig.ts";
import type { OmegaSwitches } from "../crew/omegaConfig.ts";
import { configureOmegaWorkers } from "../crew/omegaWorkers.ts";
import { omegaContext } from "../crew/omegaContext.ts";
import { Pacer, realSleep } from "../crew/pacing.ts";
import type { Sleep } from "../crew/pacing.ts";
import { throwIfStopped } from "../crew/stepAbort.ts";
import { endWords, scanFailedMessage } from "../report/endWords.ts";
import { Budget, runFlags, sessionFilePath, stepLimitsFor } from "../crew/steps.ts";
import type { CourtContext, FlagOutcome, StepDeps, StepLog, StepTarget } from "../crew/steps.ts";
import { createRunLog } from "../log.ts";
import { runScout } from "../scout/scout.ts";
import { runScoutAsWorkflow } from "../scout/scoutGraph.ts";
import { adapterFor, DEFAULT_PR, loadNightConfig, loadTargets, renderPrTitle, sonarProjectKeyFor } from "../targets/config.ts";
import type { PrConfig } from "../targets/config.ts";
import { realPreflightDeps, runNightPreflight, runPreflight } from "./preflight.ts";
import type { CheckResult } from "./preflight.ts";
import { fakeAdapter } from "../targets/fake.ts";
import { fakeHold, fakeScoutScan, fakeSendBackOnce } from "./fakeHold.ts";
import { runTirion } from "../tools/tirion.ts";
import { createGithub } from "../tools/github.ts";
import { reportOnce } from "./prReport.ts";
import { createSonar } from "../tools/sonar.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { killLabelledContainers } from "../tools/godocker.ts";
import type { CourtVerdict, QueueEntry } from "../types.ts";
import { indexRepos } from "../logRepo.ts";
import { branchFor, resolveInside, safeFlagName, safeRef, safeSessionId, workspaceRoot } from "../validate.ts";

const TARGET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;
const SCHEDULE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface RunCounts {
  runId: string;
  queued: number;
  ready: number;
  held: number;
  send_backs: number;
  limit_pauses: number;
  tirion_calls: number;
  /** Flags whose run stopped on an error and can be resumed. */
  failed: number;
}

export interface RunLogger extends StepLog {
  read(): { event: string; flag?: string; data?: unknown }[];
}

export interface RunEnv {
  /** Base directory of the run logs and the run stores (default: ./runs). */
  runsRoot: string;
  /** scoutDir and omega are set by the callers that can checkpoint the scan (scoutGraph switch). */
  scout(o: { targetName: string; limit?: number; log: StepLog; shouldStop?: () => boolean; scoutDir?: string; omega?: OmegaSwitches; extras?: OmegaRunExtras }): Promise<QueueEntry[]>;
  /** Builds the step dependencies; the log is the run log. */
  makeDeps(log: StepLog, o?: { crewDir: string; runId?: string; memoryDir?: string; omega?: OmegaSwitches }): StepDeps;
  /** Omega switches of this run (undefined means ALL_OFF). */
  omega?: OmegaSwitches;
  /** Optional wrapper around the log the steps write to (tests use it to simulate a kill). */
  wrapLog?(log: StepLog): StepLog;
  target: StepTarget;
  pacer?: Pacer;
  sleep?: Sleep;
  now?: () => Date;
  limit?: { sleep?: Sleep; backoffSec?: number[]; maxWaitSec?: number };
  limitsSec?: Record<string, number>;
  /** Hard cap on total seconds waited on the shared usage-limit wall in one run (default 21600). */
  maxTotalWaitSec?: number;
}

export interface StartOpts {
  targetName: string;
  flags?: number;
  budgetUsd?: number;
  runId?: string;
  /** Local time "HH:MM" to wait for before starting. */
  schedule?: string;
}

interface Meta {
  runId: string;
  targetName: string;
  logPath: string;
  budgetUsd?: number;
  omega?: OmegaSwitches;
  /** Set for an organic-fill night: the repo list, the fixed end time and the per-flag estimate. */
  night?: NightPlan;
}

export interface NightPlan {
  repos: string[];
  endAtMs: number;
  flagEstimateMin: number;
}

function writeJson(p: string, data: unknown): void {
  mkdirSync(join(p, ".."), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, p);
}

/** Stable dir shared by all runs, so lessons persist across nights. */
const memoryDir = (env: RunEnv) => resolveInside(env.runsRoot, join(env.runsRoot, "memory"));
const crewDir = (env: RunEnv, runId: string) => resolveInside(env.runsRoot, join(env.runsRoot, "crew", safeSessionId(runId)));

/** Milliseconds from `now` to the next local HH:MM (today if still ahead, else tomorrow). */
export function msUntilLocalTime(hhmm: string, now: Date): number {
  const m = SCHEDULE_RE.exec(hhmm);
  if (!m) throw new Error(`invalid --schedule ${JSON.stringify(hhmm)}; use HH:MM`);
  const at = new Date(now);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime() - now.getTime();
}

/** Waits in-process (in chunks of at most an hour) until the next local HH:MM. */
export async function waitForSchedule(hhmm: string, env: Pick<RunEnv, "sleep" | "now">): Promise<void> {
  const now = env.now ?? (() => new Date());
  const sleep = env.sleep ?? realSleep;
  const fireAt = now().getTime() + msUntilLocalTime(hhmm, now());
  for (let left = fireAt - now().getTime(); left > 0; left = fireAt - now().getTime()) {
    await sleep(Math.min(left, 3_600_000));
  }
}

/** Adds a tirion_call event for each surgeon / test medic call and a court_verdict event for each verdict. */
function countingDeps(deps: StepDeps, log: StepLog): StepDeps {
  return {
    ...deps,
    runSurgeon: async (o) => {
      log.write({ agent: "surgeon", event: "tirion_call", flag: o.flag });
      return deps.runSurgeon(o);
    },
    ...(deps.runTestMedic
      ? {
          runTestMedic: async (o: Parameters<NonNullable<StepDeps["runTestMedic"]>>[0]) => {
            log.write({ agent: "testMedic", event: "tirion_call", flag: o.flag });
            return deps.runTestMedic!(o);
          },
        }
      : {}),
    ...(deps.retrySurgeon
      ? {
          retrySurgeon: async (ctx: Parameters<NonNullable<StepDeps["retrySurgeon"]>>[0]) => {
            log.write({ agent: "surgeon", event: "tirion_call", flag: ctx.entry.flag });
            return deps.retrySurgeon!(ctx);
          },
        }
      : {}),
    ...(deps.court
      ? {
          court: {
            make: (ctx: CourtContext): CourtStepDeps => {
              const made = deps.court!.make(ctx);
              return {
                ...made,
                testMedic: (failureOutput: string) => {
                  log.write({ agent: "testMedic", event: "tirion_call", flag: ctx.entry.flag });
                  return made.testMedic(failureOutput);
                },
              };
            },
          },
        }
      : {}),
    runCourtLoop: async (ctx) => {
      const verdict = await deps.runCourtLoop(ctx);
      log.write({ agent: "court", event: "court_verdict", flag: ctx.entry.flag, data: verdictLogData(verdict) });
      return verdict;
    },
  };
}

export function summarize(log: RunLogger, runId: string, entries: QueueEntry[], outcomes: FlagOutcome[], repo?: string): RunCounts {
  const events = log.read();
  const count = (name: string) => events.filter((e) => e.event === name).length;
  const heldFlags = new Set<string>();
  // With `repo`, entries and outcomes are that repo's, and so must the holds be: another repo may use the same names.
  const repos = repo === undefined ? undefined : indexRepos(events).repos;
  for (const [i, e] of events.entries()) {
    if (!e.flag || (repos && repos[i] !== repo)) continue;
    // The last of these decides, so a retry clears an earlier hold. A resume logs a saved hold as flag_held_restored.
    if (e.event === "flag_held" || e.event === "flag_held_restored") heldFlags.add(e.flag);
    if (e.event === "retry_flag") heldFlags.delete(e.flag);
    if (e.event === "court_verdict") {
      if ((e.data as { outcome?: string } | undefined)?.outcome === "held") heldFlags.add(e.flag);
      else heldFlags.delete(e.flag);
    }
  }
  const queuedFlags = new Set(entries.filter((e) => e.decision === "queued").map((e) => e.flag));
  const heldQueued = [...heldFlags].filter((f) => queuedFlags.has(f)).length;
  const ready = outcomes.filter((o) => o.status === "done" && !heldFlags.has(o.flag)).length;
  return {
    runId,
    queued: queuedFlags.size,
    ready,
    held: entries.filter((e) => e.decision === "held").length + heldQueued,
    send_backs: count("send_back"),
    limit_pauses: count("limit_pause"),
    tirion_calls: count("tirion_call"),
    failed: outcomes.filter((o) => o.status === "failed").length,
  };
}

/** Once per run: Tirion worker supervision on or off, and the run id as ambient context. */
function enableOmegaRun(runsRoot: string, runId: string, switches: OmegaSwitches): void {
  configureOmegaWorkers({ enabled: switches.tirionWorker, omegaDir: join(runsRoot, "crew", runId, "omega") });
  omegaContext.enterWith({ nightRunId: runId });
  if (switches.runStore) process.env.OMEGA_STORE_ENCRYPTION ??= "off";
}

const EDGE_LABELS: Record<string, { from: string; to: string; label: string }> = {
  "scout-surgeon": { from: "scout", to: "surgeon", label: "Scout hands the flag, evidence and baseline tests to Surgeon" },
  "surgeon-testmedic": { from: "surgeon", to: "testMedic", label: "Surgeon hands the branch to Test Medic" },
  "testmedic-court": { from: "testMedic", to: "court", label: "Test Medic hands the repaired branch to Court" },
  "court-report": { from: "court", to: "report", label: "Court hands the verdict and PR to Night Editor" },
};

/** Run store, trace file and handoff labels for flag runs, only when the runStore switch is on. */
function omegaExtrasFor(omega: OmegaSwitches, crewPath: string): { omegaExtras?: OmegaRunExtras } {
  if (!omega.runStore) return {};
  return { omegaExtras: { runStorePath: join(crewPath, "omega", "workflow-runs.json"), tracePath: join(crewPath, "omega", "traces.json"), edgeLabels: EDGE_LABELS } };
}

/** Where and how Scout's scan checkpoints, only when the scoutGraph switch is on. */
function scoutGraphOpts(omega: OmegaSwitches, crewPath: string, repo: string): { scoutDir?: string; omega?: OmegaSwitches; extras?: OmegaRunExtras } {
  if (!omega.scoutGraph) return {};
  const extras = omegaExtrasFor(omega, crewPath).omegaExtras;
  return { scoutDir: resolveInside(join(crewPath, "scout"), join(crewPath, "scout", repo)), omega, ...(extras ? { extras } : {}) };
}

/** The log steps write to: Omega-sourced handoffs when runStore is on, else Sundown's own handoff wrapping. */
function stepLogFor<L extends { write(event: NewLogEvent): unknown }>(omega: OmegaSwitches, log: L, crew: SundownCrew): L {
  return omega.runStore ? log : handoffLog(log, crew);
}

function openLog(env: RunEnv, meta: Meta): RunLogger {
  return createRunLog(resolve(env.runsRoot, meta.logPath), meta.runId, env.runsRoot) as unknown as RunLogger;
}

/** Works through the queued flags (one durable run each) and writes the run_summary event. */
async function work(rawEnv: RunEnv, meta: Meta, entries: QueueEntry[]): Promise<RunCounts> {
  const omega = meta.omega ?? ALL_OFF;
  const env: RunEnv = { ...rawEnv, omega };
  const log = openLog(env, meta);
  const hb = startHeartbeat({ log });
  try {
  const crew = defineSundownCrew();
  const stepLog = stepLogFor(omega, env.wrapLog ? env.wrapLog(log) : log, crew);
  const deps = countingDeps(env.makeDeps(log, { crewDir: crewDir(env, meta.runId), runId: meta.runId, memoryDir: memoryDir(env), omega }), log);
  const outcomes = await runFlags({
    target: env.target,
    entries: entries.filter((e) => e.decision === "queued"),
    log: stepLog,
    deps,
    runsDir: join(crewDir(env, meta.runId), "flags"),
    budget: new Budget(meta.budgetUsd ?? Infinity),
    pacer: env.pacer,
    limit: env.limit,
    limitsSec: env.limitsSec,
    retryHeld: true,
    onPhase: (phase, flag) => hb.setPhase(phase, flag),
    omega,
    ...omegaExtrasFor(omega, crewDir(env, meta.runId)),
    ...(env.maxTotalWaitSec !== undefined ? { maxTotalWaitSec: env.maxTotalWaitSec } : {}),
  });
  const counts = summarize(log, meta.runId, entries, outcomes);
  const { queued, ready, held, send_backs, limit_pauses, tirion_calls } = counts;
  log.write({ agent: "system", event: "run_summary", data: { queued, ready, held, send_backs, limit_pauses, tirion_calls } });
  return counts;
  } finally {
    hb.stop();
  }
}

export async function startRun(env: RunEnv, o: StartOpts): Promise<RunCounts> {
  if (!TARGET_KEY_RE.test(o.targetName)) throw new Error(`invalid --target ${JSON.stringify(o.targetName)}`);
  if (o.flags !== undefined && !(Number.isInteger(o.flags) && o.flags >= 1)) throw new Error("invalid --flags");
  if (o.budgetUsd !== undefined && !(Number.isFinite(o.budgetUsd) && o.budgetUsd > 0)) throw new Error("invalid --budget");
  const now = env.now ?? (() => new Date());
  const runId = safeSessionId(o.runId ?? `run-${o.targetName}-${now().getTime()}`);
  const dir = crewDir(env, runId);
  const metaPath = join(dir, "meta.json");
  if (existsSync(metaPath)) throw new Error(`run ${runId} already exists; use resume --run-id ${runId}`);
  const day = now().toISOString().slice(0, 10);
  const omega = env.omega ?? ALL_OFF;
  enableOmegaRun(env.runsRoot, runId, omega);
  const meta: Meta = {
    runId,
    omega,
    targetName: o.targetName,
    logPath: join(day, `${runId}.jsonl`),
    ...(o.budgetUsd !== undefined ? { budgetUsd: o.budgetUsd } : {}),
  };
  writeJson(metaPath, meta);
  const log = openLog(env, meta);
  if (o.schedule !== undefined) {
    await waitForSchedule(o.schedule, env);
    log.write({ agent: "system", event: "schedule_fire", data: { schedule: o.schedule } });
  }
  log.write({ agent: "system", event: "run_start", data: { target: o.targetName } });
  const entries = await env.scout({ targetName: o.targetName, ...(o.flags !== undefined ? { limit: o.flags } : {}), log, ...scoutGraphOpts(omega, dir, o.targetName) });
  writeJson(join(dir, "queue.json"), entries);
  return work(env, meta, entries);
}

export async function resumeRun(env: RunEnv, o: { runId: string }): Promise<RunCounts> {
  const dir = crewDir(env, o.runId);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) throw new Error(`no run ${o.runId} to resume`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Meta;
  enableOmegaRun(env.runsRoot, meta.runId, meta.omega ?? ALL_OFF);
  const log = openLog(env, meta);
  log.write({ agent: "system", event: "run_resume", data: { target: meta.targetName } });
  const queuePath = join(dir, "queue.json");
  let entries: QueueEntry[];
  if (existsSync(queuePath)) {
    entries = JSON.parse(readFileSync(queuePath, "utf8")) as QueueEntry[];
  } else {
    // The earlier process stopped before the queue was saved: Scout reads, it does not change anything.
    entries = await env.scout({ targetName: meta.targetName, log, ...scoutGraphOpts(meta.omega ?? ALL_OFF, dir, meta.targetName) });
    writeJson(queuePath, entries);
  }
  return work(env, meta, entries);
}

// ---- Organic-fill night: one run over an ordered list of repos until an end time ----

export type NightEndReason = "repos_exhausted" | "end_time" | "budget" | "limit_exhausted" | "error" | "stopped";

export interface NightStartOpts {
  repos: string[];
  /** Local "HH:MM"; the night ends at its next occurrence. */
  endTime: string;
  flagEstimateMin: number;
  budgetUsd?: number;
  runId?: string;
  now?: () => Date;
  /** Aborting starts no new flag (a running flag finishes) and ends the night with "stopped". */
  signal?: AbortSignal;
}

interface NightState {
  /** Repos whose flags are all finished, with their outcomes (so a resume never rescans or reruns them). */
  done: Record<string, FlagOutcome[]>;
}

export type NightEnvFactory = (repo: string) => RunEnv;

export async function startNight(envFor: NightEnvFactory, o: NightStartOpts): Promise<RunCounts> {
  if (o.repos.length === 0) throw new Error("night needs at least one repo");
  for (const r of o.repos) if (!TARGET_KEY_RE.test(r)) throw new Error(`invalid repo ${JSON.stringify(r)}`);
  if (!(Number.isInteger(o.flagEstimateMin) && o.flagEstimateMin >= 1)) throw new Error("invalid flagEstimateMin");
  if (o.budgetUsd !== undefined && !(Number.isFinite(o.budgetUsd) && o.budgetUsd > 0)) throw new Error("invalid --budget");
  const env = envFor(o.repos[0]!);
  const now = o.now ?? env.now ?? (() => new Date());
  const start = now();
  const runId = safeSessionId(o.runId ?? `run-night-${start.getTime()}`);
  const dir = crewDir(env, runId);
  const metaPath = join(dir, "meta.json");
  if (existsSync(metaPath)) throw new Error(`run ${runId} already exists; use resume --run-id ${runId}`);
  const omega = env.omega ?? ALL_OFF;
  enableOmegaRun(env.runsRoot, runId, omega);
  const meta: Meta = {
    runId,
    omega,
    targetName: o.repos[0]!,
    logPath: join(start.toISOString().slice(0, 10), `${runId}.jsonl`),
    ...(o.budgetUsd !== undefined ? { budgetUsd: o.budgetUsd } : {}),
    night: { repos: [...o.repos], endAtMs: start.getTime() + msUntilLocalTime(o.endTime, start), flagEstimateMin: o.flagEstimateMin },
  };
  writeJson(metaPath, meta);
  openLog(env, meta).write({ agent: "system", event: "run_start", ts: start.toISOString(), data: { target: meta.targetName, night: meta.night } });
  return nightWork(envFor, meta, now, o.signal);
}

export async function resumeNight(envFor: NightEnvFactory, o: { runId: string; runsRoot: string; now?: () => Date; signal?: AbortSignal }): Promise<RunCounts> {
  const metaPath = join(crewDir({ runsRoot: o.runsRoot } as RunEnv, o.runId), "meta.json");
  if (!existsSync(metaPath)) throw new Error(`no run ${o.runId} to resume`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Meta;
  if (!meta.night) throw new Error(`run ${o.runId} is not a night run`);
  enableOmegaRun(o.runsRoot, meta.runId, meta.omega ?? ALL_OFF);
  const first = envFor(meta.night.repos[0]!);
  openLog(first, meta).write({ agent: "system", event: "run_resume", data: { target: meta.targetName, night: meta.night } });
  return nightWork(envFor, meta, o.now ?? first.now ?? (() => new Date()), o.signal);
}

/** Works the repos in order until the list is exhausted, the end time comes, or the budget is spent. Never waits. */
async function nightWork(rawEnvFor: NightEnvFactory, meta: Meta, now: () => Date, signal?: AbortSignal): Promise<RunCounts> {
  const omega = meta.omega ?? ALL_OFF;
  const envFor: NightEnvFactory = (repo) => ({ ...rawEnvFor(repo), omega });
  const night = meta.night!;
  const firstEnv = envFor(night.repos[0]!);
  const log = openLog(firstEnv, meta);
  const hb = startHeartbeat({ log });
  try {
  const dir = crewDir(firstEnv, meta.runId);
  const statePath = join(dir, "night-state.json");
  const state: NightState = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as NightState) : { done: {} };
  const estimateMs = night.flagEstimateMin * 60_000;
  const tooLate = (): boolean => now().getTime() + estimateMs > night.endAtMs;
  const budget = new Budget(meta.budgetUsd ?? Infinity);
  const budgetStops = (): number => log.read().filter((e) => e.event === "budget_stop").length;
  // Flag counts are taken repo by repo and added up: two repos can each have a flag with the same name.
  const parts: RunCounts[] = [];
  let reason: NightEndReason = "repos_exhausted";
  const limitWalls = (): number => log.read().filter((e) => e.event === "limit_wall_exhausted").length;
  const limitWallsBefore = limitWalls();
  const TERMINAL: string[] = ["repos_exhausted", "end_time", "budget", "limit_exhausted"];
  const writeEnd = (why: NightEndReason, message?: string): void => {
    // A night that already ended for good (e.g. a resume of a finished night) gets no second night_end.
    if (log.read().some((e) => e.event === "night_end" && TERMINAL.includes(String((e.data as { reason?: unknown } | undefined)?.reason)))) return;
    const reposDone = night.repos.filter((r) => state.done[r] !== undefined);
    // From the log, not memory, so a resumed night still knows which scans failed.
    const scanFailed = new Set(log.read().filter((e) => e.event === "night_repo_failed").map((e) => (e.data as { repo?: unknown } | undefined)?.repo));
    const unscanned = night.repos.filter((r) => !reposDone.includes(r) && scanFailed.has(r));
    log.write({
      agent: "system",
      event: "night_end",
      data: {
        reason: why,
        endAtIso: new Date(night.endAtMs).toISOString(),
        endedAtIso: now().toISOString(),
        reposDone,
        reposNotDone: night.repos.filter((r) => !reposDone.includes(r)),
        message: why === "error" ? (message ?? "").slice(0, 200) : why === "repos_exhausted" && unscanned.length > 0 ? scanFailedMessage(unscanned) : endWords(why),
      },
    });
  };

  try {
  for (const repo of night.repos) {
    const queuePath = join(dir, `queue-${repo}.json`);
    const finished = state.done[repo];
    if (finished) {
      parts.push(summarize(log, meta.runId, JSON.parse(readFileSync(queuePath, "utf8")) as QueueEntry[], finished, repo));
      continue;
    }
    if (signal?.aborted) { reason = "stopped"; break; }
    if (budget.exhausted()) { reason = "budget"; break; }
    if (tooLate()) { reason = "end_time"; break; }
    const env = envFor(repo);
    log.write({ agent: "system", event: "night_repo_start", data: { repo } });
    let entries: QueueEntry[];
    let scoutStopped = false;
    if (existsSync(queuePath)) {
      entries = JSON.parse(readFileSync(queuePath, "utf8")) as QueueEntry[];
    } else {
      const scan = () => {
        scoutStopped = false;
        return env.scout({
          targetName: repo,
          log,
          ...scoutGraphOpts(omega, dir, repo),
          shouldStop: () => {
            if (!tooLate() && !signal?.aborted) return false;
            scoutStopped = true;
            return true;
          },
        });
      };
      try {
        entries = await scan().catch(scan);
      } catch (e) {
        // One repo's broken scan must not end the night: it stays not done and the next repo runs.
        log.write({ agent: "system", event: "night_repo_failed", data: { repo, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) } });
        continue;
      }
      writeJson(queuePath, entries);
    }
    const crew = defineSundownCrew();
    const stepLog = stepLogFor(omega, env.wrapLog ? env.wrapLog(log) : log, crew);
    const deps = countingDeps(env.makeDeps(log, { crewDir: dir, runId: meta.runId, memoryDir: memoryDir(env), omega }), log);
    let refused = false;
    const stopsBefore = budgetStops();
    const outcomes = await runFlags({
      target: env.target,
      entries: entries.filter((e) => e.decision === "queued"),
      log: stepLog,
      deps,
      runsDir: join(dir, "flags", repo),
      budget,
      pacer: env.pacer,
      limit: env.limit,
      limitsSec: env.limitsSec,
      retryHeld: true,
      onPhase: (phase, flag) => hb.setPhase(phase, flag),
      omega,
      ...omegaExtrasFor(omega, dir),
      canStart: () => {
        if (signal?.aborted) {
          refused = true;
          return "night was stopped";
        }
        if (!tooLate()) return undefined;
        refused = true;
        return "would not finish before the end time";
      },
      ...(env.maxTotalWaitSec !== undefined ? { maxTotalWaitSec: env.maxTotalWaitSec } : {}),
    });
    const part = summarize(log, meta.runId, entries, outcomes, repo);
    parts.push(part);
    const limitHit = limitWalls() > limitWallsBefore;
    const complete = !refused && !scoutStopped && budgetStops() === stopsBefore && !limitHit;
    log.write({ agent: "system", event: "night_repo_done", data: { repo, queued: part.queued, ready: part.ready, held: part.held, complete } });
    if (!complete) {
      reason = budgetStops() > stopsBefore ? "budget" : limitHit ? "limit_exhausted" : signal?.aborted ? "stopped" : "end_time";
      break;
    }
    state.done[repo] = outcomes;
    writeJson(statePath, state);
  }
  } catch (e) {
    writeEnd("error", e instanceof Error ? e.message : String(e));
    throw e;
  }

  writeEnd(reason);
  const sum = (key: "queued" | "ready" | "held" | "failed"): number => parts.reduce((n, p) => n + p[key], 0);
  // Send-backs, limit pauses and Tirion calls are plain event counts over the whole log.
  const counts: RunCounts = { ...summarize(log, meta.runId, [], []), queued: sum("queued"), ready: sum("ready"), held: sum("held"), failed: sum("failed") };
  const { queued, ready, held, send_backs, limit_pauses, tirion_calls } = counts;
  log.write({ agent: "system", event: "run_summary", data: { queued, ready, held, send_backs, limit_pauses, tirion_calls } });
  return counts;
  } finally {
    hb.stop();
  }
}

// ---- Real dependencies (used by the CLI only; tests inject fakes) ----

function head(repoDir: string): string {
  return execFileSync(GIT_BIN, ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", windowsHide: true }).trim();
}

/** Newest commit on base..branch whose subject is not a Test Medic commit (same rule as checkBranchBoundaries); HEAD when there is none. */
export function deriveSurgeonCommit(repoDir: string, baseBranch: string, branch: string): string {
  const out = execFileSync(GIT_BIN, ["log", "--format=%H%x09%s", `${safeRef(baseBranch)}..${safeRef(branch)}`, "--"], { cwd: repoDir, encoding: "utf8", windowsHide: true });
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (!line.slice(tab + 1).startsWith(TEST_MEDIC_COMMIT_PREFIX)) return line.slice(0, tab);
  }
  return head(repoDir);
}

const SHA_RE = /^[0-9a-f]{40,64}$/;

/** Court loop state in .git/sundown/<flag>.court.json, written atomically. */
export function courtStateStore(repoDir: string, flag: string, branch: string): { load(): CourtState | undefined; save(s: CourtState): void; clear(): void } {
  const git = (args: string[]) => execFileSync(GIT_BIN, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const file = () => join(resolve(repoDir, git(["rev-parse", "--git-common-dir"])), "sundown", `${safeFlagName(flag)}.court.json`);
  return {
    load() {
      try {
        const p = file();
        if (!existsSync(p)) return undefined;
        const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
        const { attempt, retryReason, medicRan, surgeonCommit } = raw;
        if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) return undefined;
        if (typeof medicRan !== "boolean") return undefined;
        if (retryReason !== undefined && (typeof retryReason !== "string" || retryReason.length > 100_000)) return undefined;
        if (typeof surgeonCommit !== "string" || !SHA_RE.test(surgeonCommit)) return undefined;
        try {
          git(["merge-base", "--is-ancestor", surgeonCommit, safeRef(branch)]);
        } catch {
          return undefined;
        }
        return { attempt, medicRan, surgeonCommit, ...(retryReason !== undefined ? { retryReason } : {}) };
      } catch {
        return undefined;
      }
    },
    save(s) {
      const p = file();
      mkdirSync(join(p, ".."), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(s));
      renameSync(tmp, p);
    },
    clear() {
      rmSync(file(), { force: true });
    },
  };
}

/** Drops the Test Medic commit before a Surgeon retry. Refuses unless on `<prefix><flag>` (default `sundown/`) with surgeonCommit an ancestor of HEAD. Untracked files (e.g. .gocache-tmp) are kept. */
export function resetToSurgeonCommit(repoDir: string, flag: string, surgeonCommit: string, branchPrefix: string = "sundown/"): void {
  const run = (args: string[]) => execFileSync(GIT_BIN, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const current = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const expected = branchFor(flag, branchPrefix);
  if (current !== expected) throw new Error(`refusing reset: on branch ${current}, expected ${expected}`);
  try {
    run(["merge-base", "--is-ancestor", surgeonCommit, "HEAD"]);
  } catch {
    throw new Error(`refusing reset: ${surgeonCommit} is not an ancestor of HEAD`);
  }
  run(["reset", "--hard", surgeonCommit]);
}

export function realDeps(o: { repo: string; targetName: string; repoDir: string; baseBranch: string; generatedPaths: string[]; sonarWaitSec?: number; courtParallel?: number; sonarProjectKey: string; adapter: ReturnType<typeof adapterFor>; pr?: PrConfig; log: StepLog; crewDir?: string; runId?: string; memoryDir?: string; sleep?: Sleep }): StepDeps {
  const { repoDir, baseBranch, adapter } = o;
  const pr: PrConfig = o.pr ?? { ...DEFAULT_PR, labels: [] };
  const branchPrefix = pr.branchPrefix;
  /** Lessons from other flags of this night; logs lessons_used with the count for every Surgeon call. */
  const lessonsFor = async (flag: string, log: StepLog): Promise<string[]> => {
    let lessons: string[] = [];
    if (o.memoryDir) {
      try {
        lessons = await loadLessons(o.memoryDir, o.repo, 3, flag);
      } catch {
        lessons = [];
      }
    }
    log.write({ agent: "surgeon", event: "lessons_used", flag, data: { count: lessons.length } });
    return lessons;
  };
  const github = createGithub(undefined, {
    allowedRepos: [o.repo],
    baseBranch,
    warn: (message) => o.log.write({ agent: "nightEditor", event: "label_warning", data: { message } }),
  });
  const sonarProject = o.sonarProjectKey;
  /** Base-side leftovers findings, kept for the whole run: rounds and flags with the same units share them. */
  const leftoversBaseCache = new Map<string, Set<string>>();
  const surgeonRun: StepDeps["runSurgeon"] = async (a) =>
    runSurgeon({ repoDir: a.repoDir, baseBranch: a.baseBranch, flag: a.flag, flagFile: a.flagFile, evidence: a.evidence, lessons: await lessonsFor(a.flag, a.log), adapter, branchPrefix, log: a.log, sessionFile: sessionFilePath(a.repoDir, a.flag) });
  /** The checks, PR, Sonar and Test Medic closures shared by the court loop and the graph's court steps. */
  const courtClosures = (ctx: CourtContext): Omit<CourtStepDeps, "log" | "flag"> => {
    const flag = safeFlagName(ctx.entry.flag);
    const branch = ctx.surgery.branch;
    const memo = createCheckMemo({ git: defaultGitRun(repoDir), log: ctx.log, flag });
    return {
      ...(ctx.onPr ? { onPr: ctx.onPr } : {}),
      ...(o.memoryDir
        ? {
            onLesson: async (check: string, text: string) => {
              if (await appendLesson(o.memoryDir!, { flag, check, text, repo: o.repo })) {
                ctx.log.write({ agent: "court", event: "lesson_written", flag, data: { check } });
              }
            },
          }
        : {}),
      testMedic: (failureOutput) => runTestMedic({ repoDir, flag, failureOutput, adapter, branchPrefix, log: ctx.log }),
      checks123: async (role, hooks) => {
        const base = { repoDir, baseRef: baseBranch, baselineTests: ctx.entry.baselineTests, adapter, generatedPaths: o.generatedPaths };
        // Boundaries are checked per commit range (Surgeon vs Test Medic commits), then build and behaviour.
        const bb = await checkBranchBoundaries({ repoDir, baseRef: baseBranch, branch, adapter, generatedPaths: o.generatedPaths });
        // Build and behaviour do not depend on boundaries: run them so one send-back carries every problem.
        const rest = await runChecks123({ ...base, branch: bb.surgeonRef, role, independent: true, memo, ...(hooks?.onBuildPassed ? { onBuildPassed: hooks.onBuildPassed } : {}), ...(hooks?.parallel ? { contended: true } : {}) });
        const out = [bb.check, ...rest.slice(1)];
        // Test Medic commits exist: they must not weaken tests.
        if (bb.surgeonRef !== branch && out.every((c) => c.passed)) {
          out.push(await checkTestIntegrity({ repoDir, baseRef: bb.surgeonRef, branch, adapter }));
        }
        return out;
      },
      leftovers: () => memo.run("leftovers", { base: baseBranch, branch }, () => checkLeftovers({ repoDir, baseRef: baseBranch, branch, adapter, baseCache: leftoversBaseCache })),
      flagGone: (scope = "all") => memo.run("flagGone", { flag, scope, generatedPaths: o.generatedPaths ?? null }, () => checkFlagGone({ repoDir, baseRef: baseBranch, branch, flag, generatedPaths: o.generatedPaths, adapter, scope })),
      openPr: async () => {
        throwIfStopped(); // runCourtLoop reaches this without going through courtSteps
        await github.pushBranch({ repoDir, repo: o.repo, branch: safeRef(branch), branchPrefix });
        const opened = await github.openPullRequest({
          repo: o.repo,
          base: baseBranch,
          head: branch,
          draft: true,
          title: renderPrTitle(pr, flag),
          body: buildPrBody({
            flag, evidence: ctx.entry.evidence, filesChanged: ctx.surgery.filesChanged, linesRemoved: ctx.surgery.linesRemoved,
            linesAdded: ctx.surgery.linesAdded, testsKept: ctx.entry.baselineTests, testsChanged: [], gate: "pending",
            retries: 0, tirionSessionId: ctx.surgery.tirionSessionId, outcome: "pending",
            review: { adapter, changedPaths: ctx.surgery.filesChanged, generatedPaths: o.generatedPaths, repoDir },
            ...(o.pr?.bodyFooter ? { bodyFooter: o.pr.bodyFooter } : {}),
            ...(o.runId !== undefined ? { runId: o.runId } : {}),
          }),
        });
        if (o.pr?.labels.length) await github.addLabels({ repo: o.repo, number: opened.number, labels: o.pr.labels });
        return { number: opened.number, url: opened.url, headSha: head(repoDir) };
      },
      sonar: (p) => checkSonar({ sonar: createSonar({ projectKey: sonarProject }), prNumber: p.number, headSha: p.headSha, timeoutSec: o.sonarWaitSec }),
      reason: (checks) => writeReason({ flag, checks, log: ctx.log }),
    };
  };
  // stderr is captured so a failure is logged with git's own message.
  const gitHere = (args: string[]) => execFileSync(GIT_BIN, args, { cwd: repoDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const dropChanges = () => {
    gitHere(["reset", "--hard", "-q"]);
    gitHere(["clean", "-fdq", "-e", ".gocache-tmp", "-e", ".tirion*"]);
  };
  /** A stopped step's command may still be writing to the tree; nothing touches it until all of them have exited. */
  const endCommands = () =>
    killLiveCommands({
      warn: (alive) => o.log.write({ agent: "system", event: "prepare_warning", data: { error: `${alive} stopped command(s) still running after 60 s; waiting` } }),
    });
  /** Waits for the remote to answer (network down, VPN, laptop waking up), for at most 30 minutes. */
  const waitForOrigin = async (): Promise<void> => {
    const sleep = o.sleep ?? realSleep;
    const git = defaultGitRun(repoDir);
    let waitedMs = 0;
    for (;;) {
      const startedMs = Date.now();
      if ((await git(["ls-remote", "origin", "HEAD"])).code === 0) return;
      waitedMs += Date.now() - startedMs;
      if (waitedMs >= 30 * 60_000) break;
      await sleep(60_000);
      waitedMs += 60_000;
    }
    o.log.write({ agent: "system", event: "prepare_warning", data: { error: "origin did not answer within 30 minutes; continuing" } });
  };
  /** Names the flag the working tree's uncommitted edits belong to. */
  const ownerFile = join(repoDir, ".git", "sundown", "tree-owner");
  return {
    prepareRepo: async ({ flag, fresh }) => {
      await endCommands();
      // A kill during a git command leaves the lock behind, and every later git command would fail on it.
      rmSync(join(repoDir, ".git", "index.lock"), { force: true });
      const owner = existsSync(ownerFile) ? readFileSync(ownerFile, "utf8").trim() : undefined;
      if (!fresh && owner === flag) return; // resume in the middle of a flag: its uncommitted edits stay
      if (fresh) await waitForOrigin();
      // No owner while the tree changes, so a kill in between never leaves a wrong one.
      rmSync(ownerFile, { force: true });
      dropChanges();
      // A flag with finished steps goes on from its own branch, if it has one.
      const branch = branchFor(safeFlagName(flag), branchPrefix);
      const hasBranch = !fresh && (await defaultGitRun(repoDir)(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
      gitHere(["switch", "-q", hasBranch ? branch : safeRef(baseBranch)]);
      mkdirSync(join(ownerFile, ".."), { recursive: true });
      writeFileSync(ownerFile, flag);
    },
    limitsSec: stepLimitsFor({ buildTimeoutSec: o.adapter.buildTimeoutSec, sonarWaitSec: o.sonarWaitSec }),
    runSurgeon: surgeonRun,
    retrySurgeon: async (ctx) => {
      const flag = safeFlagName(ctx.entry.flag);
      resetToSurgeonCommit(repoDir, flag, deriveSurgeonCommit(repoDir, baseBranch, ctx.surgery.branch), branchPrefix);
      return runSurgeon({
        repoDir, baseBranch, flag, flagFile: ctx.entry.evidence[0] ?? "", evidence: ctx.entry.evidence, retryReason: ctx.retryReason, lessons: await lessonsFor(flag, ctx.log), adapter, branchPrefix,
        log: ctx.log, sessionFile: sessionFilePath(repoDir, flag),
      });
    },
    scoutRecheck: async (entry) => {
      const git = await defaultGitRun(repoDir)(["grep", "-l", "-F", "--", entry.flag, baseBranch]);
      if (git.code !== 0) return "flag already removed on the base branch";
      const open = await github.listOpenSundownBranches(o.repo, branchPrefix);
      return open.includes(branchFor(safeFlagName(entry.flag), branchPrefix)) ? "an open PR already exists for this flag" : undefined;
    },
    court: { make: (ctx) => ({ ...courtClosures(ctx), log: ctx.log, flag: safeFlagName(ctx.entry.flag) }) },
    discardLeftovers: async () => {
      await endCommands();
      dropChanges();
    },
    runCourtLoop: async (ctx: CourtContext): Promise<CourtVerdict> => {
      const flag = safeFlagName(ctx.entry.flag);
      const branch = ctx.surgery.branch;
      let surgeonCommit = deriveSurgeonCommit(repoDir, baseBranch, branch);
      const store = courtStateStore(repoDir, flag, branch);
      const countCall = (agent: "surgeon" | "testMedic") => ctx.log.write({ agent, event: "tirion_call", flag });
      const closures = courtClosures(ctx);
      return runCourtLoop({
        ...closures,
        flag,
        log: ctx.log,
        ...(o.courtParallel !== undefined ? { courtParallel: o.courtParallel } : {}),
        state: {
          load: () => {
            const s = store.load();
            if (s) surgeonCommit = deriveSurgeonCommit(repoDir, baseBranch, branch);
            return s;
          },
          save: (s) => store.save(s),
          clear: () => store.clear(),
        },
        surgeonCommit: () => surgeonCommit,
        // Attempt 1 is the Surgeon step that already ran; later attempts carry the send-back reason.
        surgeon: async (retryReason) => {
          if (retryReason === undefined) return ctx.surgery;
          throwIfStopped();
          countCall("surgeon");
          resetToSurgeonCommit(repoDir, flag, surgeonCommit, branchPrefix);
          const r = await runSurgeon({
            repoDir, baseBranch, flag, flagFile: ctx.entry.evidence[0] ?? "", evidence: ctx.entry.evidence, retryReason, lessons: await lessonsFor(flag, ctx.log), adapter, branchPrefix,
            log: ctx.log, sessionFile: sessionFilePath(repoDir, flag),
          });
          surgeonCommit = head(repoDir);
          return r;
        },
        testMedic: async (failureOutput) => {
          countCall("testMedic");
          return closures.testMedic(failureOutput);
        },
      });
    },
    report: (c) =>
      reportOnce(
        { github, repo: o.repo, repoDir, baseBranch, adapter, warn: (message) => o.log.write({ agent: "court", event: "pr_report_warning", data: { message } }), generatedPaths: o.generatedPaths, ...(o.pr?.bodyFooter ? { bodyFooter: o.pr.bodyFooter } : {}), ...(o.runId !== undefined ? { runId: o.runId } : {}), events: () => (o.log as Partial<RunLogger>).read?.() ?? [] },
        { entry: c.entry, surgery: c.surgery, verdict: c.verdict },
        c.log,
      ),
  };
}

function cliEnv(targetName: string | undefined, targetsFile: string): RunEnv {
  const targets = loadTargets(targetsFile, workspaceRoot());
  return {
    runsRoot: resolve("runs"),
    scout: (o) => {
      const opts = { targetName: o.targetName, targets, ...(o.limit !== undefined ? { limit: o.limit } : {}), ...(o.shouldStop ? { shouldStop: o.shouldStop } : {}), log: o.log };
      return o.scoutDir && o.omega?.scoutGraph ? runScoutAsWorkflow({ ...opts, storeDir: o.scoutDir, ...(o.extras ? { extras: o.extras } : {}) }) : runScout(opts);
    },
    makeDeps: (log, m) => {
      if (!targetName) throw new Error("no target");
      const t = targets[targetName]!;
      return realDeps({ repo: t.repo, targetName, repoDir: resolve(t.localDir), baseBranch: t.baseBranch, generatedPaths: t.generatedPaths, sonarWaitSec: t.sonarWaitSec, courtParallel: t.courtParallel, sonarProjectKey: sonarProjectKeyFor(t), adapter: adapterFor(t), pr: t.pr, log, ...(m ? { crewDir: m.crewDir, ...(m.memoryDir !== undefined ? { memoryDir: m.memoryDir } : {}), ...(m.runId !== undefined ? { runId: m.runId } : {}) } : {}) });
    },
    target: { name: targetName ?? "", repoDir: targetName ? resolve(targets[targetName]!.localDir) : "", baseBranch: targetName ? targets[targetName]!.baseBranch : "main" },
    pacer: new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 30 }),
  };
}

const RUN_ID_RE = /^[A-Za-z0-9_.-]+$/;

/** Counts rebuilt from numbers and a validated run id, safe to print. */
export function printableCounts(c: RunCounts): RunCounts {
  const m = RUN_ID_RE.exec(c.runId);
  if (!m) throw new Error("invalid run id");
  const n = (v: number) => (Number.isFinite(v) ? Number(v) : 0);
  return {
    runId: m[0], queued: n(c.queued), ready: n(c.ready), held: n(c.held), send_backs: n(c.send_backs),
    limit_pauses: n(c.limit_pauses), tirion_calls: n(c.tirion_calls), failed: n(c.failed),
  };
}

const FAKE_TIRION = join(import.meta.dirname, "..", "tools", "fake-tirion.mjs");

/** Court's step deps for the offline environment: checks pass, Sonar is green, no Test Medic work. */
function fakeCourtDeps(ctx: CourtContext, effect: (step: string, flag: string) => void): CourtStepDeps {
  const flag = ctx.entry.flag;
  const pass = (name: Check["name"]): Check => ({ name, passed: true, detail: "" });
  const pr = { number: 1, url: "https://example.invalid/pull/1", headSha: "fake-head" };
  return {
    log: ctx.log,
    flag,
    checks123: async (role) => {
      await fakeHold("courtCheck");
      const behaviour: Check = process.env.SUNDOWN_FAKE_HOLD === "testMedic" && role === "surgeon" ? { name: "behaviour", passed: false, detail: "fake behaviour failure" } : pass("behaviour");
      return [pass("boundaries"), pass("build"), behaviour];
    },
    leftovers: async () => pass("leftovers"),
    flagGone: async () => pass("flagGone"),
    openPr: async () => pr,
    sonar: async () => {
      await fakeHold("courtVerdict");
      effect("court", flag);
      const red = fakeSendBackOnce(join(ctx.target.repoDir, ".git", "sundown", `${flag}.fake-sendback`));
      return red ? { name: "sonar", passed: false, detail: "fake sonar red" } : pass("sonar");
    },
    reason: async () => "fake send-back reason",
    testMedic: async () => {
      await fakeHold("testMedic");
      effect("testMedic", flag);
    },
    ...(ctx.onPr ? { onPr: ctx.onPr } : {}),
  };
}

/**
 * Offline environment (SUNDOWN_FAKE=1): the real Surgeon runs against a fixture repo with the fake adapter and the fake
 * Tirion; Court and report are plain fakes. SUNDOWN_FAKE_EFFECTS (optional file) gets one JSON line per step effect.
 */
export function fakeEnv(o: { runsRoot: string; repoDir: string; effectsFile?: string }): RunEnv {
  const effect = (step: string, flag: string) => {
    if (o.effectsFile) appendFileSync(o.effectsFile, JSON.stringify({ step, flag }) + "\n");
  };
  const flag = "fake_flag";
  return {
    runsRoot: o.runsRoot,
    scout: async (s) => {
      effect("scout", flag);
      if (s.scoutDir && s.omega?.scoutGraph) return fakeScoutScan({ repoDir: o.repoDir, flag, scoutDir: s.scoutDir, log: s.log, ...(s.extras ? { extras: s.extras } : {}) });
      return [{ repo: "fake", flag, decision: "queued", evidence: ["flags.txt:1"], baselineTests: [] }];
    },
    makeDeps: () => ({
      runSurgeon: async (a) => {
        await fakeHold("surgeon");
        return runSurgeon({
          repoDir: a.repoDir, baseBranch: a.baseBranch, flag: a.flag, flagFile: a.flagFile, evidence: a.evidence,
          adapter: fakeAdapter, log: a.log, sessionFile: sessionFilePath(a.repoDir, a.flag),
          runTirion: (t) => runTirion({ ...t, bin: process.execPath, binArgs: [FAKE_TIRION] }),
        }).then((r) => {
          effect("surgeon", a.flag);
          return r;
        });
      },
      retrySurgeon: async (ctx) => {
        await fakeHold("surgeon");
        effect("retrySurgeon", ctx.entry.flag);
        return ctx.surgery;
      },
      scoutRecheck: async () => {
        await fakeHold("scout");
        return undefined;
      },
      court: { make: (ctx) => fakeCourtDeps(ctx, effect) },
      runCourtLoop: async (ctx) => {
        effect("court", ctx.entry.flag);
        return { outcome: "ready", attempt: 1, checks: [] };
      },
      report: async (c) => {
        await fakeHold("report");
        effect("report", c.entry.flag);
        return { flag: c.entry.flag, outcome: c.verdict.outcome, prUrl: null };
      },
    }),
    target: { name: "fake", repoDir: o.repoDir, baseBranch: "main" },
  };
}

function fakeFromEnv(): RunEnv {
  const repo = process.env.SUNDOWN_FAKE_REPO;
  if (!repo) throw new Error("SUNDOWN_FAKE=1 needs SUNDOWN_FAKE_REPO (a git repo with branch main)");
  return fakeEnv({ runsRoot: resolve("runs"), repoDir: resolve(repo), ...(process.env.SUNDOWN_FAKE_EFFECTS ? { effectsFile: resolve(process.env.SUNDOWN_FAKE_EFFECTS) } : {}) });
}

/** An AbortSignal that fires on the first SIGINT or SIGTERM. */
function nightSignal(): AbortSignal {
  const ac = new AbortController();
  const stop = (): void => ac.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return ac.signal;
}

export async function main(argv: string[] = process.argv.slice(2), inject: { preflight?: (target: string, targetsFile: string) => Promise<CheckResult[]>; nightPreflight?: (repos: string[], targetsFile: string) => Promise<CheckResult[]>; ensureLabels?: (repo: string) => Promise<{ created: string[]; failed: { name: string; error: string }[] }>; killContainers?: () => Promise<void> } = {}): Promise<number> {
  const fake = process.env.SUNDOWN_FAKE === "1";
  // Containers of an earlier, killed run of this checkout may still be writing to the repos: stop them before any step.
  const killContainers = inject.killContainers ?? (fake ? async () => {} : () => killLabelledContainers());
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      target: { type: "string" },
      flags: { type: "string" },
      budget: { type: "string" },
      "run-id": { type: "string" },
      schedule: { type: "string" },
      "targets-file": { type: "string" },
      "skip-preflight": { type: "boolean" },
      night: { type: "boolean" },
      until: { type: "string" },
      "night-file": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const cmd = positionals[0];
  if (positionals.length !== 1 || (cmd !== "start" && cmd !== "resume")) throw new Error("usage: run.ts start|resume ...");
  const targetsFile = resolveInside(workspaceRoot(), values["targets-file"] ?? "sundown.targets.yml");
  let counts: RunCounts;
  if (cmd === "start" && values.night) {
    // The repo list comes from the night file; --target is ignored.
    if (values.until !== undefined && !SCHEDULE_RE.test(values.until)) throw new Error(`invalid --until ${JSON.stringify(values.until)}; use HH:MM`);
    if (values.budget !== undefined && !/^\d+(\.\d+)?$/.test(values.budget)) throw new Error("invalid --budget");
    const targets = loadTargets(targetsFile, workspaceRoot());
    const plan = loadNightConfig(values["night-file"] ?? "sundown.night.yml", targets, workspaceRoot());
    if (!fake && !values["skip-preflight"]) {
      const checks = await (inject.nightPreflight ?? ((rs, f) => runNightPreflight(realPreflightDeps(loadTargets(f, workspaceRoot())), { repos: rs })))(plan.repos, targetsFile);
      const bad = checks.filter((c) => !c.ok);
      if (bad.length > 0) {
        console.log(JSON.stringify({ ok: false, error: `preflight failed: ${bad.map((c) => `${c.name}: ${c.detail}`).join("; ")}` }));
        return 2;
      }
    }
    if (!fake) {
      for (const repo of plan.repos) {
        try {
          const r = await (inject.ensureLabels ?? ((name) => createGithub(undefined, { allowedRepos: [name] }).ensureLabels({ repo: name })))(targets[repo]!.repo);
          for (const f of r.failed) console.error(`labels_warning: could not create label ${f.name}: ${f.error}`);
        } catch (e) {
          console.error(`labels_warning: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    const nightOmega = loadOmegaSwitches();
    await killContainers();
    counts = await startNight((repo) => ({ ...(fake ? fakeFromEnv() : cliEnv(repo, targetsFile)), omega: nightOmega }), {
      repos: plan.repos,
      endTime: values.until ?? plan.endTime,
      flagEstimateMin: plan.flagEstimateMin,
      ...(values.budget !== undefined ? { budgetUsd: Number(values.budget) } : {}),
      ...(values["run-id"] !== undefined ? { runId: values["run-id"] } : {}),
      signal: nightSignal(),
    });
  } else if (cmd === "start") {
    if (!values.target) throw new Error("missing required --target");
    if (!TARGET_KEY_RE.test(values.target)) throw new Error(`invalid --target ${JSON.stringify(values.target)}`);
    if (!fake) {
      const targets = loadTargets(targetsFile, workspaceRoot());
      if (!Object.hasOwn(targets, values.target)) throw new Error(`unknown target ${JSON.stringify(values.target)}; known: ${Object.keys(targets).join(", ")}`);
    }
    if (values.flags !== undefined && !/^[1-9]\d{0,5}$/.test(values.flags)) throw new Error("invalid --flags");
    if (values.budget !== undefined && !/^\d+(\.\d+)?$/.test(values.budget)) throw new Error("invalid --budget");
    if (!fake && !values["skip-preflight"]) {
      const checks = await (inject.preflight ?? ((t, f) => { const targets = loadTargets(f, workspaceRoot()); return runPreflight(realPreflightDeps(targets), { target: t }); }))(values.target, targetsFile);
      const bad = checks.filter((c) => !c.ok);
      if (bad.length > 0) {
        console.log(JSON.stringify({ ok: false, error: `preflight failed: ${bad.map((c) => `${c.name}: ${c.detail}`).join("; ")}` }));
        return 2;
      }
    }
    if (!fake) {
      // Best effort: a labels failure is only a warning.
      try {
        const t = loadTargets(targetsFile, workspaceRoot())[values.target]!;
        const r = await (inject.ensureLabels ?? ((repo) => createGithub(undefined, { allowedRepos: [repo] }).ensureLabels({ repo })))(t.repo);
        for (const f of r.failed) console.error(`labels_warning: could not create label ${f.name}: ${f.error}`);
      } catch (e) {
        console.error(`labels_warning: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await killContainers();
    counts = await startRun({ ...(fake ? fakeFromEnv() : cliEnv(values.target, targetsFile)), omega: loadOmegaSwitches() }, {
      targetName: values.target,
      ...(values.flags !== undefined ? { flags: Number(values.flags) } : {}),
      ...(values.budget !== undefined ? { budgetUsd: Number(values.budget) } : {}),
      ...(values["run-id"] !== undefined ? { runId: values["run-id"] } : {}),
      ...(values.schedule !== undefined ? { schedule: values.schedule } : {}),
    });
  } else {
    if (!values["run-id"]) throw new Error("missing required --run-id");
    const runId = safeSessionId(values["run-id"]);
    const metaPath = join(resolve("runs"), "crew", runId, "meta.json");
    if (!existsSync(metaPath)) throw new Error(`no run ${runId} to resume`);
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { targetName: string; night?: NightPlan };
    await killContainers();
    counts = meta.night
      ? await resumeNight((repo) => (fake ? fakeFromEnv() : cliEnv(repo, targetsFile)), { runId, runsRoot: resolve("runs"), signal: nightSignal() })
      : await resumeRun(fake ? fakeFromEnv() : cliEnv(meta.targetName, targetsFile), { runId });
  }
  const foundRunId = readdirSync(join(resolve("runs"), "crew")).find((d) => d === counts.runId);
  if (foundRunId === undefined) throw new Error("invalid run id");
  const num = (v: number): number => (Number.isFinite(v) ? Number(v) : 0);
  const queued = num(counts.queued);
  const ready = num(counts.ready);
  const held = num(counts.held);
  const sendBacks = num(counts.send_backs);
  const limitPauses = num(counts.limit_pauses);
  const tirionCalls = num(counts.tirion_calls);
  const failed = num(counts.failed);
  console.log(
    `{"runId":${JSON.stringify(foundRunId)},"queued":${queued},"ready":${ready},"held":${held},"send_backs":${sendBacks},` +
      `"limit_pauses":${limitPauses},"tirion_calls":${tirionCalls},"failed":${failed}}`,
  );
  return counts.failed === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    },
  );
}
