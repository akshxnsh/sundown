import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, NeedsInputError, StepTimeout, flagSteps, runFlags, withTimeLimit, limitFor } from "./steps.ts";
import type { Json } from "./omega.ts";
import type { StepDeps } from "./steps.ts";
import type { CourtVerdict, QueueEntry, SurgeryResult } from "../types.ts";
import type { NewLogEvent } from "../log.ts";

const entry = (flag: string): QueueEntry => ({ repo: "t", flag, decision: "queued", evidence: [`flags.go:${flag}`], baselineTests: [] });
const surgery = (flag: string): SurgeryResult => ({ branch: `sundown/${flag}`, tirionSessionId: "sess-12345678", filesChanged: ["a.go"], linesRemoved: 3, linesAdded: 1, tirionOk: true });
const ready: CourtVerdict = { outcome: "ready", attempt: 1, checks: [] };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "steps-"));
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };
  const target = { name: "t", repoDir: join(dir, "repo"), baseBranch: "main" };
  mkdirSync(target.repoDir, { recursive: true });
  return { dir, events, log, target, runsDir: join(dir, "runs") };
}

function deps(over: Partial<StepDeps> = {}): StepDeps & { reported: string[] } {
  const reported: string[] = [];
  return {
    reported,
    runSurgeon: async (o) => surgery(o.flag),
    runCourtLoop: async () => ready,
    report: async (c) => {
      reported.push(c.entry.flag);
      return { ok: true };
    },
    ...over,
  };
}

test("limits per step", () => {
  assert.equal(limitFor("surgeon"), 900);
  assert.equal(limitFor("testMedic"), 600);
  assert.equal(limitFor("court"), 2700);
  assert.equal(limitFor("report"), 300);
});

test("withTimeLimit throws StepTimeout with the step name and limit", async () => {
  await assert.rejects(
    withTimeLimit("surgeon", 0.02, () => new Promise(() => undefined)),
    (e: Error) => e instanceof StepTimeout && e.message === "step surgeon over 0.02s",
  );
  assert.equal(await withTimeLimit("x", 1, async () => 5), 5);
});

test("a step timeout holds the flag and the next flag still runs", async () => {
  const s = setup();
  const d = deps({
    runSurgeon: async (o) => (o.flag === "slow" ? new Promise<SurgeryResult>(() => undefined) : surgery(o.flag)),
  });
  const out = await runFlags({ target: s.target, entries: [entry("slow"), entry("fast")], log: s.log, deps: d, runsDir: s.runsDir, limitsSec: { surgeon: 0.05 } });
  assert.deepEqual(out, [
    { flag: "slow", status: "held", reason: "step surgeon over 0.05s" },
    { flag: "fast", status: "done" },
  ]);
  assert.deepEqual(d.reported, ["fast"]);
  assert.ok(s.events.some((e) => e.event === "flag_held" && e.flag === "slow"));
});

test("a court timeout after the pr opened still logs the pr url", async () => {
  const s = setup();
  const d = deps({
    runCourtLoop: async (ctx) => {
      ctx.onPr?.({ number: 7, url: "https://example.test/pr/7" });
      return new Promise<CourtVerdict>(() => undefined);
    },
  });
  const out = await runFlags({ target: s.target, entries: [entry("f")], log: s.log, deps: d, runsDir: s.runsDir, limitsSec: { court: 0.05 } });
  assert.equal(out[0]!.status, "held");
  const held = s.events.find((e) => e.event === "flag_held")!;
  assert.equal((held.data as any).prUrl, "https://example.test/pr/7");
});

test("a request for human input holds the flag", async () => {
  const s = setup();
  const d = deps({
    runSurgeon: async () => {
      throw new NeedsInputError("Tirion asked a question");
    },
  });
  const out = await runFlags({ target: s.target, entries: [entry("ask"), entry("next")], log: s.log, deps: { ...d, runSurgeon: async (o) => { if (o.flag === "ask") throw new NeedsInputError("Tirion asked a question"); return surgery(o.flag); } }, runsDir: s.runsDir });
  assert.equal(out[0]!.status, "held");
  assert.equal(out[0]!.reason, "Tirion asked a question");
  assert.equal(out[1]!.status, "done");
});

// Fake runWorker: runs steps in order, skipping those already in `results` (the checkpoint).
async function fakeWorker(steps: ReturnType<typeof flagSteps>, results: Record<string, Json>): Promise<void> {
  for (const step of steps) {
    if (step.name in results) continue;
    results[step.name] = JSON.parse(JSON.stringify(await step.run({ runId: "r", flag: "f", target: "main", results })));
  }
}

for (const kind of ["surgeon", "court"] as const) {
  test(`a held flag stays held after restart (${kind})`, async () => {
    const s = setup();
    const ran: string[] = [];
    const d = deps({
      runSurgeon: async (o) => {
        ran.push("surgeon");
        if (kind === "surgeon") throw new NeedsInputError("Tirion asked a question");
        return surgery(o.flag);
      },
      testFailure: async () => {
        ran.push("testMedic");
        return undefined;
      },
      runCourtLoop: async () => {
        ran.push("court");
        return kind === "court" ? { outcome: "held", attempt: 1, checks: [], reasonForSurgeon: "needs a human" } : ready;
      },
      report: async () => {
        ran.push("report");
        return { ok: true };
      },
    });
    const args = { target: s.target, entry: entry("f"), log: s.log, deps: d };
    const results: Record<string, Json> = {};
    // First process: stop after the step that held.
    const first = flagSteps(args, {});
    for (const step of first) {
      results[step.name] = JSON.parse(JSON.stringify(await step.run({ runId: "r", flag: "f", target: "main", results })));
      if (step.name === kind) break;
    }
    ran.length = 0;
    // Restart: fresh state, finished steps come from the checkpoint.
    const state: { heldReason?: string } = {};
    await fakeWorker(flagSteps(args, state), results);
    assert.deepEqual(ran, []);
    assert.equal(state.heldReason, kind === "surgeon" ? "Tirion asked a question" : "needs a human");
    assert.ok(s.events.some((e) => e.event === "flag_held_restored"));
  });
}

test("runFlags reports a restored held flag as held", async () => {
  const s = setup();
  const d = deps({ runSurgeon: async () => { throw new NeedsInputError("asked"); } });
  const out = await runFlags({ target: s.target, entries: [entry("f")], log: s.log, deps: d, runsDir: s.runsDir });
  const again = await runFlags({ target: s.target, entries: [entry("f")], log: s.log, deps: d, runsDir: s.runsDir });
  assert.equal(out[0]!.status, "held");
  assert.deepEqual(again, [{ flag: "f", status: "held", reason: "asked" }]);
});

test("budget exhaustion stops new flags and logs budget_stop", async () => {
  const s = setup();
  const budget = new Budget(1);
  const d = deps({
    runSurgeon: async (o) => {
      o.log.write({ agent: "surgeon", event: "tirion_cost", flag: o.flag, costUsd: 1.5 });
      return surgery(o.flag);
    },
  });
  const out = await runFlags({ target: s.target, entries: [entry("one"), entry("two")], log: s.log, deps: d, runsDir: s.runsDir, budget });
  assert.deepEqual(out.map((o) => o.flag), ["one"]);
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.remaining(), 0);
  assert.equal(s.events.filter((e) => e.event === "budget_stop").length, 1);
  assert.equal(new Budget().exhausted(), false);
});

test("a restart passes the saved Tirion session id to the surgeon", async () => {
  const s = setup();
  mkdirSync(join(s.target.repoDir, ".git", "sundown"), { recursive: true });
  writeFileSync(join(s.target.repoDir, ".git", "sundown", "resumeme.session.json"), JSON.stringify({ sessionId: "saved-session-1" }));
  const seen: (string | undefined)[] = [];
  const d = deps({
    runSurgeon: async (o) => {
      seen.push(o.resumeSessionId);
      return surgery(o.flag);
    },
  });
  await runFlags({ target: s.target, entries: [entry("resumeme"), entry("fresh")], log: s.log, deps: d, runsDir: s.runsDir });
  assert.deepEqual(seen, ["saved-session-1", undefined]);
});

test("the surgeon step returns the whole SurgeryResult and testMedic runs only when needed", async () => {
  const s = setup();
  const medic: string[] = [];
  const d = deps({
    testFailure: async (c) => (c.entry.flag === "broken" ? "FAIL TestX" : undefined),
    runTestMedic: async (o) => {
      medic.push(o.failureOutput);
      return { fixed: true };
    },
  });
  const out = await runFlags({ target: s.target, entries: [entry("broken"), entry("fine")], log: s.log, deps: d, runsDir: s.runsDir });
  assert.deepEqual(out.map((o) => o.status), ["done", "done"]);
  assert.deepEqual(medic, ["FAIL TestX"]);
});
