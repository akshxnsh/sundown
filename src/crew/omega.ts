// Omega run store: durable, step-level checkpoint-and-resume for Sundown flag runs.
// Omega's own runner is used: each run is an Omega `defineWorkflow` (one `toolStep` per named Sundown step, built
// with `createOmega({ tools })`) executed by `AgentWorkflowRunner`. Its `onEvent` hook saves every checkpoint
// atomically (temp file + rename) into the run's directory, and a restart calls `runner.resume(...)` with that
// checkpoint so Omega itself skips the finished steps (the spike pattern in spike/workflow.mjs and spike/run.mjs).
// We do not use DurableRunController / FileDurableRunStore / DurableRunWorker: they model agent runs (AgentSpec/
// RunInput, generated ids, one shared runs file), not named steps with JSON results in a per-run directory.
// The rest of Sundown imports only from this file.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { resolveInside, safeRef, safeSessionId } from "../validate.ts";
import type { NewLogEvent } from "../log.ts";
import { currentOmegaContext, omegaContext } from "./omegaContext.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export interface RunRecord {
  runId: string;
  flag: string;
  target: string;
  done: boolean;
  lastError?: string;
}
export interface RunStore {
  dir: string;
}
export interface StepContext {
  runId: string;
  flag: string;
  target: string;
  results: Record<string, Json>;
}
export interface Step {
  name: string;
  run(ctx: StepContext): Promise<Json>;
}
export interface RunLog {
  write(event: NewLogEvent): unknown;
}

const INPUT_ID = "__input";
const FINAL_ID = "__final";

let lastStore: RunStore | undefined;

export function createRunStore(dir: string): RunStore {
  mkdirSync(dir, { recursive: true });
  lastStore = { dir };
  return lastStore;
}

function runDir(store: RunStore, runId: string): string {
  return resolveInside(store.dir, join(store.dir, safeSessionId(runId)));
}

export function writeAtomic(p: string, data: unknown): void {
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, p);
}

function load(store: RunStore, runId: string): RunRecord | undefined {
  const p = join(runDir(store, runId), "run.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as RunRecord) : undefined;
}

function save(store: RunStore, rec: RunRecord): void {
  const d = runDir(store, rec.runId);
  mkdirSync(d, { recursive: true });
  writeAtomic(join(d, "run.json"), rec);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Checkpoint = any;

function loadCheckpoint(store: RunStore, runId: string): Checkpoint | undefined {
  const p = join(runDir(store, runId), "checkpoint.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined;
}

/** Queue a flag run; a second submit of the same runId is a no-op so progress is never reset. */
export async function submitFlagRun(
  args: { runId: string; flag: string; target: string },
  store: RunStore = lastStore ?? createRunStore("runs/omega"),
): Promise<void> {
  safeSessionId(args.runId);
  safeRef(args.target);
  if (load(store, args.runId)) return;
  save(store, { runId: args.runId, flag: args.flag, target: args.target, done: false });
}

/** Names of finished steps for a run (uses the most recently created store unless one is given). */
export function stepsDone(runId: string, store: RunStore = lastStore ?? createRunStore("runs/omega")): string[] {
  const cp = loadCheckpoint(store, runId);
  const done = new Set<string>(cp?.completedNodeIds ?? []);
  return Object.keys(cp?.state?.nodes ?? {}).filter((n) => n !== INPUT_ID && n !== FINAL_ID && done.has(n));
}

/** Checkpointed JSON results of finished steps for a run, by step name. */
export function stepResults(runId: string, store: RunStore = lastStore ?? createRunStore("runs/omega")): Record<string, Json> {
  const cp = loadCheckpoint(store, runId);
  const done = new Set<string>(cp?.completedNodeIds ?? []);
  const out: Record<string, Json> = {};
  for (const n of Object.keys(cp?.state?.nodes ?? {})) {
    if (n !== INPUT_ID && n !== FINAL_ID && done.has(n)) out[n] = (cp.state.nodes[n]?.content ?? null) as Json;
  }
  return out;
}

/** The Omega role a Sundown step works as. */
function roleOfStep(name: string): string | undefined {
  if (name === "scout" || name.startsWith("examine-")) return "scout";
  if (name === "surgeon" || name === "testMedic") return name;
  if (name === "court" || name === "courtCheck" || name === "courtVerdict") return "court";
  if (name === "report") return "nightEditor";
  return undefined;
}

/** Process every unfinished run in the store. A failing step is recorded and leaves the run resumable. */
export async function runWorker(opts: {
  steps: Step[];
  store: RunStore;
  log: RunLog;
  signal?: AbortSignal;
}): Promise<void> {
  const { steps, store, log, signal } = opts;
  const ids = readdirSync(store.dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(store.dir, e.name, "run.json")))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  for (const id of ids) {
    if (signal?.aborted) return;
    const rec = load(store, id);
    if (!rec || rec.done) continue;
    const checkpoint = loadCheckpoint(store, id);
    const doneNodes = new Set<string>(checkpoint?.completedNodeIds ?? []);
    const doneNames = new Set(steps.filter((s) => doneNodes.has(s.name)).map((s) => s.name));
    const skipped = steps.filter((s) => doneNames.has(s.name)).map((s) => s.name);
    const next = steps.find((s) => !doneNames.has(s.name));
    if (skipped.length > 0 && next) {
      log.write({ agent: "system", event: "resume", flag: rec.flag, data: { skipped, resumedAt: next.name } });
    }

    const results: Record<string, Json> = {};
    for (const n of skipped) results[n] = (checkpoint.state.nodes[n]?.content ?? null) as Json;
    let stepError: string | undefined;
    let workflowRunId: string | undefined;

    const tools = steps.map((step) =>
      tool({
        name: step.name,
        description: `Sundown step ${step.name}`,
        inputSchema: {},
        execute: async () => {
          if (signal?.aborted) throw new Error("aborted");
          log.write({ agent: "system", event: "step_start", flag: rec.flag, data: { step: step.name } });
          try {
            const role = roleOfStep(step.name);
            const ctx = { ...currentOmegaContext(), flag: rec.flag, nodeId: step.name, ...(role !== undefined ? { role } : {}), ...(workflowRunId !== undefined ? { workflowRunId } : {}) };
            const result = await omegaContext.run(ctx, () => step.run({ runId: rec.runId, flag: rec.flag, target: rec.target, results }));
            const json = JSON.parse(JSON.stringify(result ?? null)) as Json;
            results[step.name] = json;
            log.write({ agent: "system", event: "step_done", flag: rec.flag, data: { step: step.name } });
            return json;
          } catch (e) {
            stepError = e instanceof Error ? e.message : String(e);
            log.write({ agent: "system", event: "step_failed", flag: rec.flag, data: { step: step.name, error: stepError } });
            throw e;
          }
        },
      }),
    );

    const workflow = defineWorkflow({
      id: `sundown-${rec.runId}`,
      name: `Sundown flag run ${rec.runId}`,
      steps: [
        inputStep(INPUT_ID),
        ...tools.map((t, i) => toolStep(steps[i].name, t, { arguments: {} })),
        outputStep(FINAL_ID, { inputFrom: `nodes.${steps[steps.length - 1]?.name ?? INPUT_ID}.content` }),
      ],
    }).workflow;

    const cpFile = join(runDir(store, id), "checkpoint.json");
    const runner = new AgentWorkflowRunner({
      runtime: createOmega({ tools }).runtime,
      onEvent: (event: { kind: string; checkpoint?: unknown; workflowRunId?: string }) => {
        if (event.kind === "workflow.started" && typeof event.workflowRunId === "string") workflowRunId = event.workflowRunId;
        if (event.kind === "workflow.checkpointed") writeAtomic(cpFile, event.checkpoint);
      },
    });

    const input = { runId: rec.runId, flag: rec.flag, target: rec.target };
    let status: string;
    try {
      const out = checkpoint
        ? await runner.resume(workflow, { input: checkpoint.state?.input ?? input }, { checkpoint, runId: rec.runId })
        : await runner.run(workflow, { input });
      status = out.status;
    } catch (e) {
      status = "failed";
      stepError ??= e instanceof Error ? e.message : String(e);
    }

    if (status === "succeeded") {
      delete rec.lastError;
      rec.done = true;
    } else {
      rec.lastError = stepError ?? `workflow ${status}`;
    }
    save(store, rec);
  }
}
