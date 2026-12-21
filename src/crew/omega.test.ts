import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { createRunStore, graphEdgeIds, runWorker, stepResults, stepsDone, submitFlagRun, type EdgeSpec, type FlagGraph, type Step } from "./omega.ts";
import type { NewLogEvent } from "../log.ts";

test("restart skips finished steps and resumes at the failed one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-"));
  const store = createRunStore(dir);
  const effects: string[] = [];
  let dies = true;
  const mk = (name: string): Step => ({
    name,
    async run() {
      if (name === "two" && dies) throw new Error("process died");
      effects.push(name);
      return { name, n: effects.length };
    },
  });
  const steps = [mk("one"), mk("two"), mk("three")];
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };

  await submitFlagRun({ runId: "run-00001", flag: "f1", target: "main" });
  await runWorker({ steps, store, log });
  assert.deepEqual(stepsDone("run-00001", store), ["one"]);
  assert.deepEqual(effects, ["one"]);

  dies = false;
  const store2 = createRunStore(dir);
  await submitFlagRun({ runId: "run-00001", flag: "f1", target: "main" }, store2);
  await runWorker({ steps, store: store2, log });
  assert.deepEqual(effects, ["one", "two", "three"]);
  assert.deepEqual(stepsDone("run-00001"), ["one", "two", "three"]);
  const resume = events.filter((e) => e.event === "resume");
  assert.equal(resume.length, 1);
  assert.equal(resume[0].agent, "system");
  assert.deepEqual(resume[0].data, { skipped: ["one"], resumedAt: "two" });

  await runWorker({ steps, store: store2, log });
  assert.deepEqual(effects, ["one", "two", "three"]);
});

const labels = {
  "input-one": { from: "input", to: "one", label: "Input hands to one" },
  "one-two": { from: "one", to: "two", label: "One hands to two" },
};

function twoSteps(onOne?: () => void): Step[] {
  return ["one", "two"].map((name) => ({ name, async run() { if (name === "one") onOne?.(); return { name }; } }));
}

test("extras.runStorePath saves the run to Omega's run store and logs omega handoffs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-"));
  const store = createRunStore(dir);
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };
  const runStorePath = join(dir, "omega", "workflow-runs.json");
  await submitFlagRun({ runId: "run-00002", flag: "f2", target: "main" }, store);
  await runWorker({ steps: twoSteps(), store, log, extras: { runStorePath, edgeLabels: labels } });
  const records = await new FileWorkflowRunStore(runStorePath).list();
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "succeeded");
  assert.equal(records[0].metadata?.flag, "f2");
  const handoffs = events.filter((e) => e.event === "handoff");
  assert.equal(handoffs.length, 2);
  assert.ok(handoffs.every((e) => (e.data as { source?: string }).source === "omega"));
});

test("a stopped then resumed run is saved twice and skipped steps get no handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-"));
  const store = createRunStore(dir);
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };
  const runStorePath = join(dir, "omega", "workflow-runs.json");
  const ac = new AbortController();
  await submitFlagRun({ runId: "run-00003", flag: "f3", target: "main" }, store);
  const extras = { runStorePath, edgeLabels: labels };
  await runWorker({ steps: twoSteps(() => ac.abort()), store, log, signal: ac.signal, extras });
  const firstHandoffs = events.filter((e) => e.event === "handoff").length;
  await runWorker({ steps: twoSteps(), store, log, extras });
  const records = await new FileWorkflowRunStore(runStorePath).list();
  assert.equal(records.length, 2);
  assert.equal(records[1].metadata?.resumed, true);
  const edgeIds = events.filter((e) => e.event === "handoff").map((e) => (e.data as { edgeId: string }).edgeId);
  assert.equal(new Set(edgeIds).size, edgeIds.length);
  assert.ok(edgeIds.length >= firstHandoffs);
});

test("rejects invalid run ids", async () => {
  const store = createRunStore(mkdtempSync(join(tmpdir(), "omega-")));
  await assert.rejects(submitFlagRun({ runId: "../x", flag: "f", target: "main" }, store));
});

// ---- graph support ----
const again = (equals: boolean) => ({ path: "output.content.again", equals });

function graphFor(order: string[], onStep?: (name: string, n: number) => void, counts: Record<string, number> = {}): FlagGraph {
  const mk = (name: string): Step => ({
    name,
    async run() {
      counts[name] = (counts[name] ?? 0) + 1;
      order.push(name);
      onStep?.(name, counts[name]);
      return { name, n: counts[name], held: false, again: name === "c" && counts[name] < 2 };
    },
  });
  const edges: EdgeSpec[] = [
    { from: "a", to: "b", label: "A to B", condition: { path: "output.content.held", equals: false } },
    { from: "a", to: "d", label: "A holds", condition: { path: "output.content.held", equals: true } },
    { from: "b", to: "c", label: "B to C" },
    { from: "c", to: "b", label: "C loops to B", loop: { until: again(false), maxPasses: 3 } },
    { from: "c", to: "d", label: "C to D", condition: again(false) },
    { from: "c", to: "d", label: "C out of passes", kind: "fallback" },
  ];
  return { steps: ["a", "b", "c", "d"].map(mk), edges, first: "a", last: "d" };
}

function graphEnv(runId: string) {
  const store = createRunStore(mkdtempSync(join(tmpdir(), "omega-")));
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };
  return { store, events, log, runId };
}

const GRAPH_ORDER = ["a", "b", "c", "b", "c", "d"];

test("graph run loops c back to b until again is false", async () => {
  const env = graphEnv("run-00010");
  const order: string[] = [];
  await submitFlagRun({ runId: env.runId, flag: "g1", target: "main" }, env.store);
  await runWorker({ graph: graphFor(order), store: env.store, log: env.log });
  assert.deepEqual(order, GRAPH_ORDER);
  assert.equal(stepResults(env.runId, env.store).c !== undefined, true);
});

test("runWorker needs exactly one of steps or graph", async () => {
  const env = graphEnv("run-00011");
  await assert.rejects(runWorker({ store: env.store, log: env.log }));
  await assert.rejects(runWorker({ steps: [], graph: graphFor([]), store: env.store, log: env.log }));
});

test("a kill in pass 2's b resumes without rerunning pass 1 and ends with the same results", async () => {
  const clean = graphEnv("run-00012");
  await submitFlagRun({ runId: clean.runId, flag: "g2", target: "main" }, clean.store);
  await runWorker({ graph: graphFor([]), store: clean.store, log: clean.log });
  const expected = stepResults(clean.runId, clean.store);

  const env = graphEnv("run-00013");
  const order: string[] = [];
  const ac = new AbortController();
  const counts: Record<string, number> = {};
  await submitFlagRun({ runId: env.runId, flag: "g2", target: "main" }, env.store);
  await runWorker({ graph: graphFor(order, (n, c) => { if (n === "b" && c === 2) ac.abort(); }, counts), store: env.store, log: env.log, signal: ac.signal });
  assert.deepEqual(order, ["a", "b", "c", "b"]);
  await runWorker({ graph: graphFor(order, undefined, counts), store: env.store, log: env.log });
  assert.deepEqual(order.slice(4), ["c", "d"]);
  assert.deepEqual(stepResults(env.runId, env.store), expected);
  const resume = env.events.filter((e) => e.event === "resume");
  assert.equal(resume.length, 1);
  assert.equal((resume[0].data as { loopPass?: number }).loopPass, 2);
});

test("graph edges get omega handoffs, duplicate edge pairs get distinct ids", async () => {
  const env = graphEnv("run-00014");
  const graph = graphFor([]);
  const ids = graphEdgeIds(graph.edges);
  assert.equal(new Set(ids).size, ids.length);
  const edgeLabels = Object.fromEntries(graph.edges.map((e, i) => [ids[i], { from: e.from, to: e.to, label: e.label }]));
  await submitFlagRun({ runId: env.runId, flag: "g3", target: "main" }, env.store);
  await runWorker({ graph, store: env.store, log: env.log, extras: { edgeLabels } });
  const handoffs = env.events.filter((e) => e.event === "handoff").map((e) => e.data as { label: string; source: string });
  assert.ok(handoffs.length >= 3);
  assert.ok(handoffs.every((h) => h.source === "omega"));
  const labels2 = handoffs.map((h) => h.label);
  assert.ok(labels2.includes("A to B") && labels2.includes("C loops to B") && labels2.includes("C to D"));
});

test("fallback edge reaches the final step when passes run out", async () => {
  const env = graphEnv("run-00015");
  const order: string[] = [];
  const graph = graphFor(order);
  graph.steps[2] = { name: "c", async run() { order.push("c"); return { again: true }; } };
  await submitFlagRun({ runId: env.runId, flag: "g4", target: "main" }, env.store);
  await runWorker({ graph, store: env.store, log: env.log });
  assert.equal(order.at(-1), "d");
  assert.equal(order.filter((n) => n === "c").length, 3);
});
