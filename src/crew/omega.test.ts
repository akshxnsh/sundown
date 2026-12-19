import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("rejects invalid run ids", async () => {
  const store = createRunStore(mkdtempSync(join(tmpdir(), "omega-")));
  await assert.rejects(submitFlagRun({ runId: "../x", flag: "f", target: "main" }, store));
});
