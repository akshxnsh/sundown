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
import { AgentWorkflowRunner, FileTraceSink, FileWorkflowRunStore, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@future-agi/omega-core";
import type { AgentWorkflowCondition } from "@future-agi/omega-core";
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

/** One edge of a flag graph; `loop` makes it a bounded loop edge, `kind: "fallback"` a fallback edge. */
export interface EdgeSpec {
  from: string;
  to: string;
  label: string;
  condition?: AgentWorkflowCondition;
  loop?: { until: AgentWorkflowCondition; maxPasses: number };
  kind?: "fallback";
}
export interface FlagGraph {
  steps: Step[];
  edges: EdgeSpec[];
  first: string;
  last: string;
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

/**
 * Who a step event is about. Scout's scan run keeps the target repo in its flag slot, so its examine-NNN
 * step events name the repo in data and carry no flag (a repo is not a flag).
 */
function stepSubject(rec: { flag: string }, stepName: string): { flag?: string; repo?: string } {
  return stepName.startsWith("examine-") ? { repo: rec.flag } : { flag: rec.flag };
}

function stepEvent(event: string, rec: { flag: string }, stepName: string, extra: Record<string, Json> = {}): { agent: "system"; event: string; flag?: string; data: Record<string, Json> } {
  const { flag, repo } = stepSubject(rec, stepName);
  return { agent: "system", event, ...(flag !== undefined ? { flag } : {}), data: { step: stepName, ...(repo !== undefined ? { repo } : {}), ...extra } };
}

/** Optional Omega run store, trace file and handoff labels for a run (all off unless given). */
export interface OmegaRunExtras {
  runStorePath?: string;
  tracePath?: string;
  edgeLabels?: Record<string, { from: string; to: string; label: string }>;
}

const STREAM_KINDS = new Set(["workflow.started", "workflow.step.started", "workflow.step.finished", "workflow.step.failed", "workflow.finished", "workflow.failed"]);
const STREAM_FIELDS = ["kind", "timestamp", "nodeId", "workflowRunId", "superstep"];

type StreamEvent = { kind: string; checkpoint?: Checkpoint; workflowRunId?: string } & Record<string, unknown>;

/** Keeps only the small, JSON-safe fields of a workflow event for the run store. */
function slimEvent(event: StreamEvent): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const k of STREAM_FIELDS) if (event[k] !== undefined) out[k] = event[k] as Json;
  return out;
}

/** Logs one Omega-sourced handoff for each newly matched edge that has a label. */
function makeHandoffWriter(log: RunLog, flag: string, extras: OmegaRunExtras, seen: Set<string>, doneNames: Set<string>): (checkpoint: Checkpoint) => void {
  return (checkpoint) => {
    const ids: unknown = checkpoint?.matchedEdgeIds;
    if (!Array.isArray(ids)) return;
    for (const edgeId of ids as string[]) {
      const edge = extras.edgeLabels?.[edgeId];
      if (seen.has(edgeId)) continue;
      seen.add(edgeId);
      if (!edge || doneNames.has(edge.to)) continue;
      log.write({ agent: "system", event: "handoff", flag, data: { from: edge.from, to: edge.to, label: edge.label, edgeId, source: "omega" } });
    }
  };
}

/** Saves a finished or stopped run to Omega's run store; a store failure only logs a warning. */
async function saveToRunStore(path: string, log: RunLog, rec: RunRecord, saved: { workflow: unknown; input: unknown; out: unknown; streamEvents: Record<string, Json>[]; resumed: boolean }): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const record: any = { workflow: saved.workflow, input: saved.input, run: saved.out, streamEvents: saved.streamEvents, metadata: { flag: rec.flag, target: rec.target, sundownRunId: rec.runId, resumed: saved.resumed } };
    await new FileWorkflowRunStore(path).save(record);
  } catch (e) {
    log.write({ agent: "system", event: "omega_store_warning", flag: rec.flag, data: { error: e instanceof Error ? e.message : String(e) } });
  }
}

/**
 * Omega's edge ids for a graph's edges: `<source>-<target>` slugs. Omega rejects duplicate ids, so a second edge
 * between the same pair gets `-2` (a third `-3`, ...). Use these as the keys of `extras.edgeLabels`.
 */
export function graphEdgeIds(edges: EdgeSpec[]): string[] {
  const seen = new Map<string, number>();
  return edges.map((e) => {
    const base = workflowEdge(e.from, e.to).id;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}

function toWorkflowEdge(e: EdgeSpec, id: string) {
  const base = workflowEdge(e.from, e.to, { id, label: e.label, ...(e.condition ? { condition: e.condition } : {}), ...(e.kind ? { kind: e.kind } : {}) });
  return e.loop ? { ...base, loop: e.loop } : base;
}

function graphEdges(graph: FlagGraph) {
  const ids = graphEdgeIds(graph.edges);
  return [workflowEdge(INPUT_ID, graph.first), ...graph.edges.map((e, i) => toWorkflowEdge(e, ids[i])), workflowEdge(graph.last, FINAL_ID)];
}

/** The pass of the checkpoint's first loop (log only), when the checkpoint has a loop tracker. */
function checkpointLoopPass(checkpoint: Checkpoint): number | undefined {
  const loops: unknown = checkpoint?.state?.loops;
  if (!loops || typeof loops !== "object") return undefined;
  const first = Object.values(loops as Record<string, { pass?: unknown }>)[0];
  return typeof first?.pass === "number" ? first.pass : undefined;
}

/** Process every unfinished run in the store. A failing step is recorded and leaves the run resumable. Give exactly one of `steps` or `graph`. */
export async function runWorker(opts: {
  steps?: Step[];
  graph?: FlagGraph;
  store: RunStore;
  log: RunLog;
  signal?: AbortSignal;
  extras?: OmegaRunExtras;
}): Promise<void> {
  const { graph, store, log, signal } = opts;
  if ((opts.steps === undefined) === (graph === undefined)) throw new Error("runWorker needs exactly one of steps or graph");
  const steps = (graph ? graph.steps : opts.steps) as Step[];
  const extras = opts.extras ?? {};
  const trace = extras.tracePath ? new FileTraceSink(extras.tracePath) : undefined;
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
      const loopPass = checkpointLoopPass(checkpoint);
      const { flag, repo } = stepSubject(rec, next.name);
      log.write({ agent: "system", event: "resume", ...(flag !== undefined ? { flag } : {}), data: { ...(repo !== undefined ? { repo } : {}), skipped, resumedAt: next.name, ...(loopPass !== undefined ? { loopPass } : {}) } });
    }

    const results: Record<string, Json> = {};
    // On a graph, a loop pass clears completion marks, so restore every node's newest output (steps read only earlier ones).
    const restored = graph ? steps.filter((s) => checkpoint?.state?.nodes?.[s.name]?.content !== undefined).map((s) => s.name) : skipped;
    for (const n of restored) results[n] = (checkpoint.state.nodes[n]?.content ?? null) as Json;
    let stepError: string | undefined;
    let workflowRunId: string | undefined;

    const tools = steps.map((step) =>
      tool({
        name: step.name,
        description: `Sundown step ${step.name}`,
        inputSchema: {},
        execute: async () => {
          if (signal?.aborted) throw new Error("aborted");
          log.write(stepEvent("step_start", rec, step.name));
          try {
            const role = roleOfStep(step.name);
            const ctx = { ...currentOmegaContext(), flag: rec.flag, nodeId: step.name, ...(role !== undefined ? { role } : {}), ...(workflowRunId !== undefined ? { workflowRunId } : {}) };
            const result = await omegaContext.run(ctx, () => step.run({ runId: rec.runId, flag: rec.flag, target: rec.target, results }));
            const json = JSON.parse(JSON.stringify(result ?? null)) as Json;
            results[step.name] = json;
            log.write(stepEvent("step_done", rec, step.name));
            return json;
          } catch (e) {
            stepError = e instanceof Error ? e.message : String(e);
            log.write(stepEvent("step_failed", rec, step.name, { error: stepError }));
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
        outputStep(FINAL_ID, { inputFrom: `nodes.${graph ? graph.last : (steps[steps.length - 1]?.name ?? INPUT_ID)}.content` }),
      ],
      ...(graph ? { edges: graphEdges(graph) } : {}),
    }).workflow;

    const cpFile = join(runDir(store, id), "checkpoint.json");
    const streamEvents: Record<string, Json>[] = [];
    const handoff = extras.edgeLabels
      ? makeHandoffWriter(log, rec.flag, extras, new Set<string>(Array.isArray(checkpoint?.matchedEdgeIds) ? checkpoint.matchedEdgeIds : []), doneNames)
      : undefined;
    const runner = new AgentWorkflowRunner({
      runtime: createOmega({ tools, ...(trace ? { trace } : {}) }).runtime,
      journal: false,
      ...(graph ? { maxSupersteps: 200 } : {}),
      onEvent: (event: StreamEvent) => {
        if (event.kind === "workflow.started" && typeof event.workflowRunId === "string") workflowRunId = event.workflowRunId;
        if (STREAM_KINDS.has(event.kind)) streamEvents.push(slimEvent(event));
        if (event.kind === "workflow.checkpointed") {
          writeAtomic(cpFile, event.checkpoint);
          handoff?.(event.checkpoint);
        }
      },
    });

    const input = { runId: rec.runId, flag: rec.flag, target: rec.target };
    let status: string;
    let out: { status: string } | undefined;
    try {
      out = checkpoint
        ? await runner.resume(workflow, { input: checkpoint.state?.input ?? input }, { checkpoint, runId: rec.runId })
        : await runner.run(workflow, { input });
      status = out.status;
    } catch (e) {
      status = "failed";
      stepError ??= e instanceof Error ? e.message : String(e);
    }
    if (out && extras.runStorePath) {
      await saveToRunStore(extras.runStorePath, log, rec, { workflow, input: { input }, out, streamEvents, resumed: !!checkpoint });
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
