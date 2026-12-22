// Per-flag steps (scout, surgeon, testMedic, court, report), time limits and the shared budget.
// Steps are plain functions with injected deps; src/crew/omega.ts runs them with checkpoint and resume.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CourtVerdict, QueueEntry, SurgeryResult } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { safeFlagName, safeSessionId } from "../validate.ts";
import { createRunStore, graphEdgeIds, runWorker, stepResults, stepsDone, submitFlagRun } from "./omega.ts";
import type { EdgeSpec, FlagGraph, Json, OmegaRunExtras, Step } from "./omega.ts";
import type { OmegaSwitches } from "./omegaConfig.ts";
import { courtCheckStep, courtVerdictStep, testMedicStepV2 } from "../agents/courtSteps.ts";
import type { CourtCheckOut, CourtStepDeps, CourtVerdictOut, TestMedicOut } from "../agents/courtSteps.ts";
import { verdictLogData } from "../agents/courtLoop.ts";
import { DEFAULT_SONAR_WAIT_SEC } from "../agents/court.ts";
import { defaultGitRun } from "../tools/git.ts";
import type { GitRun } from "../tools/git.ts";
import { LimitNotCleared, withLimitPause } from "./pacing.ts";
import type { Pacer, PausableTimer, Sleep } from "./pacing.ts";
import { stepStorage, throwIfStopped } from "./stepAbort.ts";

export interface StepLog {
  write(event: NewLogEvent): unknown;
}

export interface StepTarget {
  name: string;
  repoDir: string;
  baseBranch: string;
}

/**
 * Fixed per-step limits in seconds, roomy enough that a normal slow case does not hit them. Surgeon: three 600 s Tirion
 * tries plus the 600 s regenerate command. Test Medic: three 600 s Tirion tries. The court entries are floors.
 */
export const STEP_LIMITS_SEC: Record<string, number> = { surgeon: 2500, testMedic: 1900, court: 2700, courtCheck: 1500, courtVerdict: 3000 };
export const DEFAULT_STEP_LIMIT_SEC = 300;

/** Court limits raised to fit a target's build timeout and SonarQube wait. */
export function stepLimitsFor(cfg: { buildTimeoutSec?: number; sonarWaitSec?: number }): Record<string, number> {
  const build = cfg.buildTimeoutSec ?? 300;
  const sonar = cfg.sonarWaitSec ?? DEFAULT_SONAR_WAIT_SEC;
  const courtCheck = Math.max(STEP_LIMITS_SEC.courtCheck!, build + 1500);
  // 1800: a full recheck after Test Medic (build and 600 s of tests), two 300 s leftover scans; then the Sonar wait.
  const courtVerdict = Math.max(STEP_LIMITS_SEC.courtVerdict!, sonar + build + 1800);
  return { courtCheck, courtVerdict, court: Math.max(STEP_LIMITS_SEC.court!, courtCheck + courtVerdict) };
}

export function limitFor(stepName: string, overrides?: Record<string, number>): number {
  return overrides?.[stepName] ?? STEP_LIMITS_SEC[stepName] ?? DEFAULT_STEP_LIMIT_SEC;
}

export class StepTimeout extends Error {
  readonly stepName: string;
  readonly seconds: number;
  constructor(stepName: string, seconds: number) {
    super(`step ${stepName} over ${seconds}s`);
    this.name = "StepTimeout";
    this.stepName = stepName;
    this.seconds = seconds;
  }
}

/** Thrown by a dep that would have waited for a human; it always holds the flag. */
export class NeedsInputError extends Error {
  constructor(message = "step asked for human input") {
    super(message);
    this.name = "NeedsInputError";
  }
}

const MAX_SETTLE_SEC = 60;

/** Waits for a stopped step to finish, however it ends, but no longer than `ms`. */
async function settleWithin(running: Promise<unknown>, ms: number): Promise<void> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([running.then(() => undefined, () => undefined), gaveUp]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Runs fn; throws StepTimeout when it runs over `seconds`. The timer can be paused (e.g. during a limit wait).
 * On expiry the step's abort signal fires and fn is given time to stop before the throw.
 */
export async function withTimeLimit<T>(stepName: string, seconds: number, fn: (timer: PausableTimer) => Promise<T>): Promise<T> {
  let remainingMs = seconds * 1000;
  let startedAt = Date.now();
  let handle: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout!: (e: Error) => void;
  const expired = new Promise<never>((_, rej) => {
    rejectTimeout = rej;
  });
  expired.catch(() => undefined);
  const timeout = new StepTimeout(stepName, seconds);
  const controller = new AbortController();
  const arm = () => {
    startedAt = Date.now();
    handle = setTimeout(() => rejectTimeout(timeout), Math.max(0, remainingMs));
  };
  const timer: PausableTimer = {
    pause() {
      if (handle === undefined) return;
      clearTimeout(handle);
      handle = undefined;
      remainingMs -= Date.now() - startedAt;
    },
    resume() {
      if (handle === undefined) arm();
    },
  };
  arm();
  let running: Promise<T> | undefined;
  try {
    running = stepStorage.run(controller.signal, () => fn(timer));
    return await Promise.race([running, expired]);
  } catch (e) {
    if (e === timeout && running) {
      controller.abort();
      await settleWithin(running, Math.min(MAX_SETTLE_SEC, seconds) * 1000);
    }
    throw e;
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

/** Shared dollar budget; unlimited by default (subscription use). */
export class Budget {
  private spent = 0;
  readonly capUsd: number;
  constructor(capUsd: number = Infinity) {
    this.capUsd = capUsd;
  }
  spend(usd: number): void {
    if (Number.isFinite(usd) && usd > 0) this.spent += usd;
  }
  remaining(): number {
    return Math.max(0, this.capUsd - this.spent);
  }
  exhausted(): boolean {
    return this.spent >= this.capUsd;
  }
}

/** Wraps a log so every event's costUsd is charged to the budget. */
export function budgetLog(log: StepLog, budget: Budget): StepLog {
  return {
    write(event: NewLogEvent) {
      const cost = (event as { costUsd?: unknown }).costUsd;
      if (typeof cost === "number") budget.spend(cost);
      return log.write(event);
    },
  };
}

export interface CourtContext {
  target: StepTarget;
  entry: QueueEntry;
  log: StepLog;
  surgery: SurgeryResult;
  /** Court calls this once the PR is open so a later step timeout keeps the PR url. */
  onPr?: (pr: { number: number; url: string }) => void;
}

export interface StepDeps {
  runSurgeon(o: {
    repoDir: string;
    baseBranch: string;
    flag: string;
    flagFile: string;
    evidence: string[];
    log: StepLog;
    resumeSessionId?: string;
  }): Promise<SurgeryResult>;
  runTestMedic?(o: { repoDir: string; flag: string; failureOutput: string; log: StepLog }): Promise<Json>;
  /** Returns the failing test output when Test Medic is needed, otherwise undefined. */
  testFailure?(ctx: CourtContext): Promise<string | undefined>;
  runCourtLoop(ctx: CourtContext): Promise<CourtVerdict>;
  /** Court's checks and verdict as separate steps (used only by flagGraph). */
  court?: { make(ctx: CourtContext): CourtStepDeps };
  /** A later Surgeon pass with Court's reason (used only by flagGraph). */
  retrySurgeon?(ctx: CourtContext & { retryReason: string }): Promise<SurgeryResult>;
  /** A hold reason when the flag should no longer be worked on, else undefined (used only by flagGraph). */
  scoutRecheck?(entry: QueueEntry): Promise<string | undefined>;
  /** The github tool: records the result on the PR. */
  report(ctx: CourtContext & { verdict: CourtVerdict }): Promise<Json>;
  /** Step limits from the target's config; explicit `StepArgs.limitsSec` wins. */
  limitsSec?: Record<string, number>;
  /** Drops the uncommitted work of a step held for a timeout, limit or input, so the next flag starts clean. */
  discardLeftovers?(): Promise<void>;
  /**
   * Readies the shared clone before a flag runs. Uncommitted edits survive only when they are this flag's own
   * and it is not `fresh` (it has a finished step).
   */
  prepareRepo?(o: { flag: string; fresh: boolean }): Promise<void>;
}

export interface StepArgs {
  target: StepTarget;
  entry: QueueEntry;
  log: StepLog;
  deps: StepDeps;
  pacer?: Pacer;
  limit?: { sleep?: Sleep; backoffSec?: number[]; maxWaitSec?: number };
  /** Per-step limit overrides in seconds (tests use small values). */
  limitsSec?: Record<string, number>;
  /** Phase changes: a step starts, or a limit wait starts/ends. */
  onPhase?: (phase: string, flag: string) => void;
  /** Step currently running (set by flagSteps). */
  currentPhase?: { name: string };
}

/** Where runSurgeon saves the Tirion session id for a flag. */
export function sessionFilePath(repoDir: string, flag: string): string {
  return join(repoDir, ".git", "sundown", `${safeFlagName(flag)}.session.json`);
}

function savedSessionId(repoDir: string, flag: string): string | undefined {
  const p = sessionFilePath(repoDir, flag);
  if (!existsSync(p)) return undefined;
  try {
    const id = JSON.parse(readFileSync(p, "utf8"))?.sessionId;
    return typeof id === "string" ? safeSessionId(id) : undefined;
  } catch {
    return undefined;
  }
}

function tirionCall<T>(a: StepArgs, timer: PausableTimer, fn: () => Promise<T>): Promise<T> {
  return withLimitPause(
    async () => {
      await a.pacer?.beforeTirionCall();
      throwIfStopped(); // the pacer wait may have outlasted the step
      return fn();
    },
    {
      log: a.log,
      flag: a.entry.flag,
      timer,
      ...(a.onPhase ? { onWait: (w: boolean) => a.onPhase!(w ? "limit_wait" : a.currentPhase?.name ?? "running", a.entry.flag) } : {}),
      ...(a.pacer ? { wall: a.pacer } : {}), ...a.limit },
  );
}

export async function scoutStep(a: StepArgs): Promise<Json> {
  const flag = safeFlagName(a.entry.flag);
  a.log.write({ agent: "scout", event: "step_result", flag, data: { decision: a.entry.decision } });
  return { flag, repo: a.entry.repo, decision: a.entry.decision, evidence: a.entry.evidence };
}

const NOOP_TIMER: PausableTimer = { pause() {}, resume() {} };

export async function surgeonStep(a: StepArgs, timer: PausableTimer = NOOP_TIMER): Promise<Json> {
  const flag = safeFlagName(a.entry.flag);
  const resumeSessionId = savedSessionId(a.target.repoDir, flag);
  const result = await tirionCall(a, timer, () =>
    a.deps.runSurgeon({
      repoDir: a.target.repoDir,
      baseBranch: a.target.baseBranch,
      flag,
      flagFile: a.entry.evidence[0] ?? "",
      evidence: a.entry.evidence,
      log: a.log,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }),
  );
  return result as unknown as Json; // the whole SurgeryResult, tirionSessionId included
}

export async function testMedicStep(a: StepArgs, surgery: SurgeryResult, timer: PausableTimer = NOOP_TIMER): Promise<Json> {
  const ctx: CourtContext = { target: a.target, entry: a.entry, log: a.log, surgery };
  const failureOutput = await a.deps.testFailure?.(ctx);
  if (!failureOutput || !a.deps.runTestMedic) return { skipped: true };
  const run = a.deps.runTestMedic;
  return tirionCall(a, timer, () => run({ repoDir: a.target.repoDir, flag: safeFlagName(a.entry.flag), failureOutput, log: a.log }));
}

export async function courtStep(a: StepArgs, surgery: SurgeryResult, timer: PausableTimer = NOOP_TIMER, onPr?: CourtContext["onPr"]): Promise<Json> {
  const ctx: CourtContext = { target: a.target, entry: a.entry, log: a.log, surgery, ...(onPr ? { onPr } : {}) };
  const verdict = await tirionCall(a, timer, () => a.deps.runCourtLoop(ctx));
  return verdict as unknown as Json;
}

export async function reportStep(a: StepArgs, surgery: SurgeryResult, verdict: CourtVerdict, openedPr?: string): Promise<Json> {
  const full = !verdict.prUrl && openedPr ? { ...verdict, prUrl: openedPr } : verdict;
  return a.deps.report({ target: a.target, entry: a.entry, log: a.log, surgery, verdict: full });
}

export type FlagStatus = "done" | "held" | "failed";
export interface FlagOutcome {
  flag: string;
  status: FlagStatus;
  reason?: string;
  /** The hold facts isRetryableHold decides from. */
  hold?: HoldInfo;
  /** Reasons of the earlier holds when this flag was retried and held again. */
  earlierReasons?: string[];
}

/** What is known about a held flag. */
export interface HoldInfo {
  reason: string;
  prUrl?: string;
  /** The Court verdict, when the hold came from Court (its checks carry the structured infra markers). */
  verdict?: CourtVerdict;
}

interface FlagState {
  heldReason?: string;
  prUrl?: string;
  verdict?: CourtVerdict;
  earlierReason?: string;
}

const MISSING_FLAG_RE = /missing flag|flag (is )?missing|no such flag|flag not found/i;
const STEP_TIMEOUT_RE = /^step (surgeon|testMedic) over \d+(\.\d+)?s$/;

/**
 * True when a hold came only from infrastructure or the usage limit, so one more identical run may clear it.
 * Structured Court checks decide first; exact strings are the fallback. Any real failure, a ready verdict,
 * a missing flag or an open PR is never retried.
 */
export function isRetryableHold(hold: HoldInfo): boolean {
  if (hold.prUrl || hold.verdict?.prUrl) return false;
  const v = hold.verdict;
  if (v) {
    if (v.outcome !== "held") return false;
    const failed = v.checks.filter((c) => !c.passed);
    if (failed.length > 0) return failed.every((c) => c.infra === true);
  }
  if (MISSING_FLAG_RE.test(hold.reason)) return false;
  return hold.reason === "usage limit did not clear" || STEP_TIMEOUT_RE.test(hold.reason);
}

function holdReasonOf(e: unknown): string | undefined {
  if (e instanceof StepTimeout || e instanceof NeedsInputError) return e.message;
  if (e instanceof LimitNotCleared) return e.message;
  return undefined;
}

/** Finds a held result among checkpointed step results (a step's `held: true` or Court's `outcome: "held"`). */
export function heldFromResults(results: Record<string, Json>): { reason: string; prUrl?: string; verdict?: CourtVerdict } | undefined {
  for (const v of Object.values(results)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    // Court's verdict always has checks; the report step's output for a held flag does not and is not a hold of its own.
    if (v.held !== true && !(v.outcome === "held" && Array.isArray(v.checks))) continue;
    const reason = typeof v.reason === "string" ? v.reason : typeof v.reasonForSurgeon === "string" ? v.reasonForSurgeon : "flag held";
    const verdict = v.outcome === "held" && Array.isArray(v.checks) ? (v as unknown as CourtVerdict) : undefined;
    return { reason, ...(typeof v.prUrl === "string" ? { prUrl: v.prUrl } : {}), ...(verdict ? { verdict } : {}) };
  }
  return undefined;
}

type GuardedBody = (timer: PausableTimer, results: Record<string, Json>) => Promise<Json>;
type Extra = Record<string, Json> | ((results: Record<string, Json>) => Record<string, Json>);
type Guard = (name: string, body: GuardedBody, extra?: Extra) => Step;

/** True when a pull request is open for a held flag: that PR still has to be told. */
function heldWithPr(state: FlagState): boolean {
  return Boolean(state.verdict?.prUrl ?? state.prUrl);
}

/**
 * Wraps a step body with hold restore, phase, time limit and hold on timeout/limit/input. `extra` is added to skipped and held results.
 * A held flag skips every step except the report of a hold with a PR; a failure there keeps the hold reason and leaves the
 * run unfinished, so resume reports again.
 */
function makeGuarded(a: StepArgs, state: FlagState): Guard {
  return (name, body, extra = {}) => ({
    name,
    async run(ctx) {
      if (!state.heldReason) {
        const held = heldFromResults(ctx.results);
        if (held) {
          state.heldReason = held.reason;
          if (held.prUrl) state.prUrl = held.prUrl;
          if (held.verdict) state.verdict = held.verdict;
          a.log.write({ agent: "system", event: "flag_held_restored", flag: a.entry.flag, data: { step: name, reason: held.reason, ...(held.prUrl ? { prUrl: held.prUrl } : {}) } });
        }
      }
      // After a resume onPr has not run: the saved courtCheck result still has the PR.
      const savedUrl = (ctx.results.courtCheck as { pr?: { url?: string } } | undefined)?.pr?.url;
      if (savedUrl) state.prUrl ??= savedUrl;
      const added = () => (typeof extra === "function" ? extra(ctx.results) : extra);
      if (state.heldReason && !(name === "report" && heldWithPr(state))) return { skipped: true, reason: state.heldReason, ...added() };
      a.currentPhase!.name = name;
      a.onPhase?.(name, a.entry.flag);
      try {
        return await withTimeLimit(name, limitFor(name, { ...a.deps.limitsSec, ...a.limitsSec }), (timer) => body(timer, ctx.results));
      } catch (e) {
        const reason = holdReasonOf(e);
        if (reason === undefined || state.heldReason) throw e;
        state.heldReason = reason;
        a.log.write({ agent: "system", event: "flag_held", flag: a.entry.flag, data: { step: name, reason, ...(state.earlierReason ? { earlierReason: state.earlierReason } : {}), ...(state.prUrl ? { prUrl: state.prUrl } : {}) } });
        try {
          await a.deps.discardLeftovers?.();
        } catch (err) {
          a.log.write({ agent: "system", event: "discard_leftovers_failed", flag: a.entry.flag, data: { step: name, error: err instanceof Error ? err.message : String(err) } });
        }
        return { held: true, reason, ...(state.prUrl ? { prUrl: state.prUrl } : {}), ...added() };
      }
    },
  });
}

const surgeryOf = (r: Record<string, Json>) => r.surgeon as unknown as SurgeryResult;

/** The report step's body. A hold without a Court verdict still tells the open PR, with the last successful surgery. */
async function finalReport(a: StepArgs, state: FlagState, r: Record<string, Json>, court: Json | undefined): Promise<Json> {
  if (!state.heldReason) return court ? reportStep(a, surgeryOf(r), court as unknown as CourtVerdict, state.prUrl) : { skipped: true };
  // A send-back Surgeon pass that held carries the earlier surgery along (see flagGraph).
  const last = r.surgeon as unknown as (Partial<SurgeryResult> & { surgery?: SurgeryResult; attempt?: number }) | undefined;
  const surgery = last?.branch ? (last as SurgeryResult) : last?.surgery;
  if (!surgery) return { skipped: true, reason: state.heldReason };
  const verdict: CourtVerdict = state.verdict ?? {
    outcome: "held", attempt: Math.max(1, last?.attempt ?? 1), checks: [], ...(state.prUrl ? { prUrl: state.prUrl } : {}), reasonForSurgeon: state.heldReason,
  };
  return reportStep(a, surgery, verdict, state.prUrl);
}

/** The ordered Omega steps for one flag. A hold is a normal result: later steps skip and the loop moves on. */
export function flagSteps(a0: StepArgs, state: FlagState = {}): Step[] {
  const a: StepArgs = { ...a0, currentPhase: { name: "running" } };
  const guarded = makeGuarded(a, state);
  return [
    guarded("scout", () => scoutStep(a)),
    guarded("surgeon", (t) => surgeonStep(a, t)),
    guarded("testMedic", (t, r) => testMedicStep(a, surgeryOf(r), t)),
    guarded("court", async (t, r) => {
      const verdict = (await courtStep(a, surgeryOf(r), t, (pr) => { state.prUrl = pr.url; })) as unknown as CourtVerdict;
      if (verdict.outcome === "held") {
        state.heldReason = verdict.reasonForSurgeon ?? "court held the flag";
        state.verdict = verdict;
        if (verdict.prUrl) state.prUrl = verdict.prUrl;
      }
      return verdict as unknown as Json;
    }),
    guarded("report", (_t, r) => finalReport(a, state, r, r.court)),
  ];
}

// ---- Court graph (Phase 3) ----

const SCOUT_BRANCH_PREFIX = "sundown/";

/** A hold reason when the flag is gone from the tip of the base branch or a Sundown PR is already open for it. */
export async function recheckScout(o: { repoDir: string; baseBranch: string; flag: string; git?: GitRun; listOpen(): Promise<string[]> }): Promise<string | undefined> {
  const flag = safeFlagName(o.flag);
  const found = await (o.git ?? defaultGitRun(o.repoDir))(["grep", "-l", "-F", "--", flag, o.baseBranch]);
  if (found.code !== 0 || found.out.trim() === "") return "flag already removed on the base branch";
  const open = await o.listOpen();
  return open.includes(`${SCOUT_BRANCH_PREFIX}${flag}`) ? `a pull request is already open for ${SCOUT_BRANCH_PREFIX}${flag}` : undefined;
}

async function graphScout(a: StepArgs): Promise<Json> {
  const reason = await a.deps.scoutRecheck?.(a.entry);
  if (reason !== undefined) return { held: true, reason };
  return { held: false, ...(await scoutStep(a)) as Record<string, Json> };
}

function courtDepsOf(a: StepArgs, state: FlagState, r: Record<string, Json>): CourtStepDeps {
  if (!a.deps.court) throw new Error("court graph needs deps.court");
  const ctx: CourtContext = { target: a.target, entry: a.entry, log: a.log, surgery: surgeryOf(r), onPr: (pr) => { state.prUrl = pr.url; } };
  return a.deps.court.make(ctx);
}

async function graphSurgeon(a: StepArgs, t: PausableTimer, r: Record<string, Json>): Promise<Json> {
  const prev = r.courtVerdict as unknown as CourtVerdictOut | undefined;
  if (!prev || prev.again !== true) return { ...(await surgeonStep(a, t)) as Record<string, Json>, attempt: 1 };
  if (!a.deps.retrySurgeon) throw new Error("court graph needs deps.retrySurgeon");
  const retry = a.deps.retrySurgeon;
  const ctx = { target: a.target, entry: a.entry, log: a.log, surgery: surgeryOf(r), retryReason: prev.reasonForSurgeon ?? "" };
  const surgery = await tirionCall(a, t, () => retry(ctx));
  return { ...(surgery as unknown as Record<string, Json>), attempt: prev.attempt + 1 };
}

function graphVerdict(a: StepArgs, state: FlagState, r: Record<string, Json>): Promise<Json> {
  return courtVerdictStep(courtDepsOf(a, state, r), r.courtCheck as unknown as CourtCheckOut, r.testMedic as unknown as TestMedicOut).then((verdict) => {
    a.log.write({ agent: "court", event: "court_verdict", flag: a.entry.flag, data: verdictLogData(verdict) });
    if (verdict.outcome === "held") {
      state.heldReason = verdict.reasonForSurgeon ?? "court held the flag";
      state.verdict = verdict;
      if (verdict.prUrl) state.prUrl = verdict.prUrl;
    }
    return verdict as unknown as Json;
  });
}

const edge = (from: string, to: string, label: string, over: Partial<EdgeSpec> = {}): EdgeSpec => ({ from, to, label, ...over });
const heldIs = (equals: boolean) => ({ path: "output.content.held", equals });
const againIs = (equals: boolean) => ({ path: "output.content.again", equals });

export function flagGraphEdges(): EdgeSpec[] {
  return [
    edge("scout", "surgeon", "Scout hands the flag to Surgeon", { condition: heldIs(false) }),
    edge("scout", "report", "Scout holds the flag", { condition: heldIs(true) }),
    edge("surgeon", "courtCheck", "Surgeon hands the branch to Court"),
    edge("courtCheck", "testMedic", "Court hands the checked branch to Test Medic"),
    edge("testMedic", "courtVerdict", "Test Medic hands the branch back to Court"),
    edge("courtVerdict", "surgeon", "Court sends the flag back to Surgeon with the reason", { loop: { until: againIs(false), maxPasses: 3 } }),
    edge("courtVerdict", "report", "Court hands the verdict and PR to Night Editor", { condition: againIs(false) }),
    edge("courtVerdict", "report", "Court is out of passes", { kind: "fallback" }),
  ];
}

/** Handoff labels for a graph's edges, keyed by Omega edge id (for OmegaRunExtras.edgeLabels). */
export function graphEdgeLabels(edges: EdgeSpec[]): NonNullable<OmegaRunExtras["edgeLabels"]> {
  const ids = graphEdgeIds(edges);
  return Object.fromEntries(edges.map((e, i) => [ids[i]!, { from: e.from, to: e.to, label: e.label }]));
}

/** Scout, Surgeon, Court's checks, Test Medic, Court's verdict and Night Editor as a graph with a Court-to-Surgeon loop edge. */
export function flagGraph(a0: StepArgs, state: FlagState = {}): FlagGraph {
  const a: StepArgs = { ...a0, currentPhase: { name: "running" } };
  const guarded = makeGuarded(a, state);
  const steps: Step[] = [
    guarded("scout", () => graphScout(a)),
    guarded("surgeon", (t, r) => graphSurgeon(a, t, r), (r) => {
      const prev = r.courtVerdict as unknown as CourtVerdictOut | undefined;
      // A held send-back pass overwrites the surgeon result, so it keeps the earlier one for the report.
      return prev?.again === true ? { surgery: r.surgeon!, attempt: prev.attempt + 1 } : {};
    }),
    guarded("courtCheck", (_t, r) => courtCheckStep(courtDepsOf(a, state, r), (r.surgeon as { attempt?: number } | undefined)?.attempt ?? 1) as unknown as Promise<Json>),
    guarded("testMedic", (t, r) => tirionCall(a, t, () => testMedicStepV2(courtDepsOf(a, state, r), r.courtCheck as unknown as CourtCheckOut)) as unknown as Promise<Json>),
    guarded("courtVerdict", (_t, r) => graphVerdict(a, state, r), { again: false }),
    guarded("report", (_t, r) => finalReport(a, state, r, r.courtVerdict)),
  ];
  return { steps, edges: flagGraphEdges(), first: "scout", last: "report" };
}

export interface RunFlagsOpts {
  /** The run's Omega switches; courtGraph runs the Court graph. */
  omega?: OmegaSwitches;
  target: StepTarget;
  entries: QueueEntry[];
  log: StepLog;
  deps: StepDeps;
  /** Directory for the per-flag Omega run stores. */
  runsDir: string;
  budget?: Budget;
  pacer?: Pacer;
  limit?: StepArgs["limit"];
  limitsSec?: Record<string, number>;
  /** Hard cap on total seconds waited on the shared usage-limit wall in this run. */
  maxTotalWaitSec?: number;
  /** Run one end-of-queue retry pass over flags held only for infrastructure or the usage limit. */
  retryHeld?: boolean;
  /** Called before each flag starts; a returned reason means this flag and every later one are not started. */
  canStart?: (entry: QueueEntry) => string | undefined;
  /** Called when a step starts (step name as phase) and around limit waits ("limit_wait"). */
  onPhase?(phase: string, flag: string): void;
  /** Omega run store, trace file and handoff labels (only when the runStore switch is on). */
  omegaExtras?: OmegaRunExtras;
}

function graphWorkerOpts(o: RunFlagsOpts, args: StepArgs, state: FlagState, store: ReturnType<typeof createRunStore>, log: StepLog): Parameters<typeof runWorker>[0] {
  const graph = flagGraph(args, state);
  const extras = o.omegaExtras ? { ...o.omegaExtras, edgeLabels: graphEdgeLabels(graph.edges) } : undefined;
  return { graph, store, log, ...(extras ? { extras } : {}) };
}

/** Runs one flag as a durable Omega run (resumable) and reports how it ended. */
async function runOne(o: RunFlagsOpts, log: StepLog, entry: QueueEntry, runId: string, earlierReason?: string): Promise<FlagOutcome> {
    const flag = safeFlagName(entry.flag);
    const state: FlagState = earlierReason ? { earlierReason } : {};
    const args: StepArgs = { target: o.target, entry, log, deps: o.deps, pacer: o.pacer, limit: o.limit, limitsSec: o.limitsSec, ...(o.onPhase ? { onPhase: o.onPhase } : {}) };
    const store = createRunStore(join(o.runsDir, runId));
    await submitFlagRun({ runId, flag, target: o.target.baseBranch }, store);
    const runFile = join(store.dir, runId, "run.json");
    const isDone = (): boolean => existsSync(runFile) && JSON.parse(readFileSync(runFile, "utf8")).done === true;
    // A finished run does no more work, so it must not take the tree from a flag that was interrupted.
    if (!isDone()) {
      try {
        await o.deps.prepareRepo?.({ flag, fresh: stepsDone(runId, store).length === 0 });
      } catch (e) {
        log.write({ agent: "system", event: "prepare_warning", flag, data: { error: e instanceof Error ? e.message : String(e) } });
      }
    }
    await runWorker(o.omega?.courtGraph ? graphWorkerOpts(o, args, state, store, log) : { steps: flagSteps(args, state), store, log, ...(o.omegaExtras ? { extras: o.omegaExtras } : {}) });
    if (!state.heldReason) {
      // The run may have been fully finished before a restart, so no step ran to restore the hold.
      const held = heldFromResults(stepResults(runId, store));
      if (held) {
        state.heldReason = held.reason;
        if (held.prUrl) state.prUrl = held.prUrl;
        if (held.verdict) state.verdict = held.verdict;
        log.write({ agent: "system", event: "flag_held_restored", flag, data: { reason: held.reason, ...(held.prUrl ? { prUrl: held.prUrl } : {}) } });
      }
    }
    const done = isDone();
    if (state.heldReason) {
      const hold: HoldInfo = { reason: state.heldReason, ...(state.prUrl ? { prUrl: state.prUrl } : {}), ...(state.verdict ? { verdict: state.verdict } : {}) };
      const out: FlagOutcome = { flag, status: "held", reason: state.heldReason, ...(earlierReason ? { earlierReasons: [earlierReason] } : {}) };
      Object.defineProperty(out, "hold", { value: hold, enumerable: false }); // internal: keeps outcome shape stable
      return out;
    }
    return { flag, status: done ? "done" : "failed" };
}

/** Runs flags one after another; a held or failed flag never stops the loop, an exhausted budget does. */
export async function runFlags(o: RunFlagsOpts): Promise<FlagOutcome[]> {
  const budget = o.budget ?? new Budget();
  const log = budgetLog(o.log, budget);
  const outcomes: FlagOutcome[] = [];
  o.pacer?.attach({ storeRoot: o.runsDir, log, ...(o.maxTotalWaitSec !== undefined ? { maxTotalWaitSec: o.maxTotalWaitSec } : {}) });
  const budgetStop = (): boolean => {
    if (!budget.exhausted()) return false;
    log.write({ agent: "system", event: "budget_stop", data: { capUsd: budget.capUsd, remaining: budget.remaining() } });
    return true;
  };
  const refused = (entry: QueueEntry): boolean => {
    const reason = o.canStart?.(entry);
    if (reason === undefined) return false;
    log.write({ agent: "system", event: "flag_not_started", flag: entry.flag, data: { flag: entry.flag, reason } });
    return true;
  };
  for (const entry of o.entries) {
    if (budgetStop()) break;
    if (outcomes.length > 0) await o.pacer?.betweenFlags();
    if (refused(entry)) return outcomes;
    const flag = safeFlagName(entry.flag);
    outcomes.push(await runOne(o, log, entry, `run-flag-${flag}`));
  }
  if (!o.retryHeld) return outcomes;

  // One retry pass. Each retry has a fixed run id, so a kill and resume continues it and never starts a second one.
  const retryable = outcomes
    .map((out, i) => ({ out, i }))
    .filter(({ out }) => out.status === "held" && out.hold !== undefined && isRetryableHold(out.hold));
  if (retryable.length === 0) return outcomes;
  log.write({ agent: "system", event: "retry_pass_start", data: { flags: retryable.map((r) => r.out.flag), count: retryable.length } });
  let first = true;
  for (const { out, i } of retryable) {
    if (budgetStop()) break;
    if (!first) await o.pacer?.betweenFlags();
    first = false;
    const entry = o.entries.find((e) => e.flag === out.flag)!;
    if (refused(entry)) break;
    const runId = `run-flag-${out.flag}-retry1`;
    log.write({ agent: "system", event: "retry_flag", flag: out.flag, data: { runId, earlierReason: out.reason ?? "" } });
    outcomes[i] = await runOne(o, log, entry, runId, out.reason);
  }
  return outcomes;
}
