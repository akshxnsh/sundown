import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { createRunStore, runWorker, stepsDone, submitFlagRun, type Step } from "./omega.ts";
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
