// Scout's scan as an Omega workflow: one checkpointed step per candidate, so a resume continues at the next candidate.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRunStore, runWorker, stepResults, stepsDone, submitFlagRun, writeAtomic } from "../crew/omega.ts";
import type { Json, OmegaRunExtras, Step } from "../crew/omega.ts";
import type { StepLog } from "../crew/steps.ts";
import type { QueueEntry } from "../types.ts";
import { examineCandidate, prepareScout, rebuildContext } from "./scout.ts";
import type { ExamineContext, ScoutOptions } from "./scout.ts";
import type { Candidate } from "./discover.ts";

const RUN_ID = "scout-scan";

export type ScoutWorkflowOptions = ScoutOptions & { storeDir: string; log: StepLog; extras?: OmegaRunExtras };

/** examine-000, examine-001, ... (simple node ids; the flag name is in each step's output). */
export function examineStepName(index: number): string {
  return `examine-${String(index).padStart(3, "0")}`;
}

function isEntry(v: Json | undefined): v is Json & QueueEntry {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "decision" in v && "flag" in v;
}

function skippedWith(v: Json | undefined, reason: string): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v) && v.skipped === reason;
}

/** Candidate list and context: from the saved file when it exists, else a fresh discovery that is saved first. */
async function loadScan(o: ScoutWorkflowOptions): Promise<{ ctx: ExamineContext; candidates: Candidate[] }> {
  const file = join(o.storeDir, "candidates.json");
  if (existsSync(file)) {
    const candidates = JSON.parse(readFileSync(file, "utf8")) as Candidate[];
    return { ctx: await rebuildContext(o, candidates), candidates };
  }
  const scan = await prepareScout(o);
  writeAtomic(file, scan.candidates);
  return scan;
}

function examineStep(o: ScoutWorkflowOptions, ctx: ExamineContext, c: Candidate, idx: number, total: number): Step {
  return {
    name: examineStepName(idx),
    async run({ results }) {
      const earlier = Object.values(results);
      if (earlier.some((r) => skippedWith(r, "stopped"))) return { skipped: "stopped", flag: c.name };
      if (earlier.filter((r) => isEntry(r) && r.decision === "queued").length >= (o.limit ?? Infinity)) return { skipped: "limit reached", flag: c.name };
      if (o.shouldStop?.()) {
        o.log.write({ agent: "scout", event: "scout_stopped_early", data: { target: o.targetName, unexamined: total - idx } });
        return { skipped: "stopped", flag: c.name };
      }
      return (await examineCandidate(ctx, c)) as unknown as Json;
    },
  };
}

/** Runs Scout's scan as a resumable Omega run stored in o.storeDir; returns the examined entries in order. */
export async function runScoutAsWorkflow(o: ScoutWorkflowOptions): Promise<QueueEntry[]> {
  mkdirSync(o.storeDir, { recursive: true });
  const { ctx, candidates } = await loadScan(o);
  if (candidates.length === 0) return [];
  const store = createRunStore(o.storeDir);
  await submitFlagRun({ runId: RUN_ID, flag: o.targetName, target: o.targets[o.targetName]!.baseBranch ?? "main" }, store);
  const steps = candidates.map((c, i) => examineStep(o, ctx, c, i, candidates.length));
  await runWorker({ steps, store, log: o.log, ...(o.extras ? { extras: o.extras } : {}) });
  if (stepsDone(RUN_ID, store).length < steps.length) throw new Error(`scout scan of ${o.targetName} stopped before finishing; resume to continue`);
  const results = stepResults(RUN_ID, store);
  return steps.map((s) => results[s.name]).filter(isEntry);
}
