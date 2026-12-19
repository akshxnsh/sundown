// Per-flag steps (scout, surgeon, testMedic, court, report), time limits and the shared budget.
// Steps are plain functions with injected deps; src/crew/omega.ts runs them with checkpoint and resume.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CourtVerdict, QueueEntry, SurgeryResult } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { safeFlagName, safeSessionId } from "../validate.ts";
import { createRunStore, runWorker, stepResults, submitFlagRun } from "./omega.ts";
import type { Json, Step } from "./omega.ts";
import { LimitNotCleared, withLimitPause } from "./pacing.ts";
import type { Pacer, PausableTimer, Sleep } from "./pacing.ts";

export interface StepLog {
  write(event: NewLogEvent): unknown;
}

export interface StepTarget {
  name: string;
  repoDir: string;
  baseBranch: string;
}

/** Fixed per-step limits in seconds. */
export const STEP_LIMITS_SEC: Record<string, number> = { surgeon: 900, testMedic: 600, court: 2700 };
export const DEFAULT_STEP_LIMIT_SEC = 300;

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

/** Runs fn; throws StepTimeout when it runs over `seconds`. The timer can be paused (e.g. during a limit wait). */
export async function withTimeLimit<T>(stepName: string, seconds: number, fn: (timer: PausableTimer) => Promise<T>): Promise<T> {
  let remainingMs = seconds * 1000;
  let startedAt = Date.now();
  let handle: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout!: (e: Error) => void;
  const expired = new Promise<never>((_, rej) => {
    rejectTimeout = rej;
  });
  expired.catch(() => undefined);
  const arm = () => {
    startedAt = Date.now();
    handle = setTimeout(() => rejectTimeout(new StepTimeout(stepName, seconds)), Math.max(0, remainingMs));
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
  try {
    return await Promise.race([fn(timer), expired]);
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
  /** The github tool: records the result on the PR. */
  report(ctx: CourtContext & { verdict: CourtVerdict }): Promise<Json>;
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
      return fn();
    },
    { log: a.log, flag: a.entry.flag, timer, ...a.limit },
  );
}

export async function scoutStep(a: StepArgs): Promise<Json> {
  const flag = safeFlagName(a.entry.flag);
  a.log.write({ agent: "scout", event: "step_done", flag, data: { step: "scout", decision: a.entry.decision } });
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

export async function reportStep(a: StepArgs, surgery: SurgeryResult, verdict: CourtVerdict): Promise<Json> {
  return a.deps.report({ target: a.target, entry: a.entry, log: a.log, surgery, verdict });
}

export type FlagStatus = "done" | "held" | "failed";
export interface FlagOutcome {
  flag: string;
  status: FlagStatus;
  reason?: string;
}

interface FlagState {
  heldReason?: string;
  prUrl?: string;
}

function holdReasonOf(e: unknown): string | undefined {
  if (e instanceof StepTimeout || e instanceof NeedsInputError) return e.message;
  if (e instanceof LimitNotCleared) return e.message;
  return undefined;
}

/** Finds a held result among checkpointed step results (a step's `held: true` or Court's `outcome: "held"`). */
export function heldFromResults(results: Record<string, Json>): { reason: string; prUrl?: string } | undefined {
  for (const v of Object.values(results)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    if (v.held !== true && v.outcome !== "held") continue;
    const reason = typeof v.reason === "string" ? v.reason : typeof v.reasonForSurgeon === "string" ? v.reasonForSurgeon : "flag held";
    return { reason, ...(typeof v.prUrl === "string" ? { prUrl: v.prUrl } : {}) };
  }
  return undefined;
}

/** The ordered Omega steps for one flag. A hold is a normal result: later steps skip and the loop moves on. */
export function flagSteps(a: StepArgs, state: FlagState = {}): Step[] {
  const guarded = (name: string, body: (timer: PausableTimer, results: Record<string, Json>) => Promise<Json>): Step => ({
    name,
    async run(ctx) {
      if (!state.heldReason) {
        const held = heldFromResults(ctx.results);
        if (held) {
          state.heldReason = held.reason;
          if (held.prUrl) state.prUrl = held.prUrl;
          a.log.write({ agent: "system", event: "flag_held_restored", flag: a.entry.flag, data: { step: name, reason: held.reason, ...(held.prUrl ? { prUrl: held.prUrl } : {}) } });
        }
      }
      if (state.heldReason) return { skipped: true, reason: state.heldReason };
      try {
        return await withTimeLimit(name, limitFor(name, a.limitsSec), (timer) => body(timer, ctx.results));
      } catch (e) {
        const reason = holdReasonOf(e);
        if (reason === undefined) throw e;
        state.heldReason = reason;
        a.log.write({ agent: "system", event: "flag_held", flag: a.entry.flag, data: { step: name, reason, ...(state.prUrl ? { prUrl: state.prUrl } : {}) } });
        return { held: true, reason, ...(state.prUrl ? { prUrl: state.prUrl } : {}) };
      }
    },
  });
  const surgeryOf = (r: Record<string, Json>) => r.surgeon as unknown as SurgeryResult;
  return [
    guarded("scout", () => scoutStep(a)),
    guarded("surgeon", (t) => surgeonStep(a, t)),
    guarded("testMedic", (t, r) => testMedicStep(a, surgeryOf(r), t)),
    guarded("court", async (t, r) => {
      const verdict = (await courtStep(a, surgeryOf(r), t, (pr) => { state.prUrl = pr.url; })) as unknown as CourtVerdict;
      if (verdict.outcome === "held") state.heldReason = verdict.reasonForSurgeon ?? "court held the flag";
      return verdict as unknown as Json;
    }),
    guarded("report", (_t, r) => reportStep(a, surgeryOf(r), r.court as unknown as CourtVerdict)),
  ];
}

export interface RunFlagsOpts {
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
}

/** Runs flags one after another; a held or failed flag never stops the loop, an exhausted budget does. */
export async function runFlags(o: RunFlagsOpts): Promise<FlagOutcome[]> {
  const budget = o.budget ?? new Budget();
  const log = budgetLog(o.log, budget);
  const outcomes: FlagOutcome[] = [];
  for (const entry of o.entries) {
    if (budget.exhausted()) {
      log.write({ agent: "system", event: "budget_stop", data: { capUsd: budget.capUsd, remaining: budget.remaining() } });
      break;
    }
    if (outcomes.length > 0) await o.pacer?.betweenFlags();
    const flag = safeFlagName(entry.flag);
    const runId = `run-flag-${flag}`;
    const state: FlagState = {};
    const args: StepArgs = { target: o.target, entry, log, deps: o.deps, pacer: o.pacer, limit: o.limit, limitsSec: o.limitsSec };
    const store = createRunStore(join(o.runsDir, runId));
    await submitFlagRun({ runId, flag, target: o.target.baseBranch }, store);
    await runWorker({ steps: flagSteps(args, state), store, log });
    if (!state.heldReason) {
      // The run may have been fully finished before a restart, so no step ran to restore the hold.
      const held = heldFromResults(stepResults(runId, store));
      if (held) {
        state.heldReason = held.reason;
        log.write({ agent: "system", event: "flag_held_restored", flag, data: { reason: held.reason, ...(held.prUrl ? { prUrl: held.prUrl } : {}) } });
      }
    }
    const done = existsSync(join(store.dir, runId, "run.json")) && JSON.parse(readFileSync(join(store.dir, runId, "run.json"), "utf8")).done === true;
    if (state.heldReason) outcomes.push({ flag, status: "held", reason: state.heldReason });
    else if (done) outcomes.push({ flag, status: "done" });
    else outcomes.push({ flag, status: "failed" });
  }
  return outcomes;
}
