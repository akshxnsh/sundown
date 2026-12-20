import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, NeedsInputError, StepTimeout, flagSteps, isRetryableHold, runFlags, withTimeLimit, limitFor } from "./steps.ts";
import type { Json } from "./omega.ts";
import type { HoldInfo, StepDeps } from "./steps.ts";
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

// ---- isRetryableHold and the retry pass ----
const failedCheck = (name: string, infra = false) => ({ name, passed: false, detail: "x", ...(infra ? { infra: true } : {}) }) as CourtVerdict["checks"][number];
const heldVerdict = (checks: CourtVerdict["checks"], over: Partial<CourtVerdict> = {}): CourtVerdict => ({ outcome: "held", attempt: 1, checks, reasonForSurgeon: "why", ...over });

test("isRetryableHold: infrastructure and limit holds retry, real failures never do", () => {
  const yes: HoldInfo[] = [
    { reason: "usage limit did not clear" },
    { reason: "step surgeon over 900s" },
    { reason: "step testMedic over 600s" },
    { reason: "SonarQube result unavailable", verdict: heldVerdict([failedCheck("sonar", true)]) },
    { reason: "x", verdict: heldVerdict([failedCheck("sonar", true), failedCheck("leftovers", true)]) },
  ];
  for (const h of yes) assert.equal(isRetryableHold(h), true, JSON.stringify(h));
  const no: HoldInfo[] = [
    { reason: "step court over 2700s" },
    { reason: "step report over 300s" },
    { reason: "step asked for human input" },
    { reason: "flag held" },
    { reason: "usage limit did not clear", prUrl: "https://example.test/pr/1" },
    { reason: "missing flag in repo" },
    { reason: "usage limit did not clear", verdict: heldVerdict([failedCheck("behaviour")]) },
    { reason: "x", verdict: { outcome: "ready", attempt: 1, checks: [] } },
    { reason: "x", verdict: { outcome: "retry", attempt: 1, checks: [failedCheck("sonar", true)], reasonForSurgeon: "r" } },
    { reason: "x", verdict: heldVerdict([failedCheck("sonar", true)], { prUrl: "https://example.test/pr/2" }) },
  ];
  for (const h of no) assert.equal(isRetryableHold(h), false, JSON.stringify(h));
  for (const name of ["behaviour", "boundaries", "build", "leftovers", "flagGone", "testIntegrity", "sonar"]) {
    assert.equal(isRetryableHold({ reason: "x", verdict: heldVerdict([failedCheck("sonar", true), failedCheck(name)]) }), false, name);
  }
});

test("the retry pass runs once, only for retryable holds, and a kill during it does not repeat steps or retry again", async () => {
  const s = setup();
  const calls: Record<string, number> = {};
  let killCourt = true;
  const d = deps({
    runSurgeon: async (o) => {
      calls[o.flag] = (calls[o.flag] ?? 0) + 1;
      if (o.flag === "slow" && calls[o.flag] === 1) return new Promise<SurgeryResult>(() => undefined);
      if (o.flag === "stuck") return new Promise<SurgeryResult>(() => undefined);
      return surgery(o.flag);
    },
    runCourtLoop: async (ctx) => {
      if (ctx.entry.flag === "real") return heldVerdict([failedCheck("behaviour")]);
      if (ctx.entry.flag === "slow" && killCourt) {
        killCourt = false;
        throw new Error("killed");
      }
      return ready;
    },
  });
  const run = () => runFlags({ target: s.target, entries: [entry("slow"), entry("real"), entry("fine"), entry("stuck")], log: s.log, deps: d, runsDir: s.runsDir, limitsSec: { surgeon: 0.05 }, retryHeld: true });
  const first = await run();
  assert.equal(first[0]!.status, "failed"); // killed inside its retry
  assert.equal(calls.slow, 2);
  assert.equal(calls.real, 1);
  assert.equal(calls.stuck, 2);
  assert.equal(s.events.filter((e) => e.event === "retry_pass_start").length, 1);
  const retried = s.events.filter((e) => e.event === "retry_flag").map((e) => [e.flag, (e.data as any).runId, (e.data as any).earlierReason]);
  assert.deepEqual(retried, [["slow", "run-flag-slow-retry1", "step surgeon over 0.05s"], ["stuck", "run-flag-stuck-retry1", "step surgeon over 0.05s"]]);

  const second = await run(); // resume after the kill
  assert.deepEqual(second.map((o) => o.status), ["done", "held", "done", "held"]);
  assert.equal(calls.slow, 2); // surgeon not repeated
  assert.equal(calls.stuck, 2); // not retried a second time
  assert.equal(calls.real, 1);
  assert.deepEqual(second[3]!.earlierReasons, ["step surgeon over 0.05s"]);
  assert.equal(second[3]!.reason, "step surgeon over 0.05s");
  assert.ok(!existsSync(join(s.runsDir, "run-flag-slow-retry2")));
});

test("canStart refusal logs flag_not_started and starts no later flag", async () => {
  const s = setup();
  const started: string[] = [];
  const d = deps({ runSurgeon: async (o) => { started.push(o.flag); return surgery(o.flag); } });
  const out = await runFlags({
    target: s.target, entries: [entry("a"), entry("b"), entry("c")], log: s.log, deps: d, runsDir: s.runsDir,
    canStart: (e) => (e.flag === "b" ? "no time" : undefined),
  });
  assert.deepEqual(started, ["a"]);
  assert.deepEqual(out.map((o) => [o.flag, o.status]), [["a", "done"]]);
  const ev = s.events.filter((e) => e.event === "flag_not_started");
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.flag, "b");
  assert.deepEqual(ev[0]!.data, { flag: "b", reason: "no time" });
});

test("canStart is also asked before a retry and stops the retry pass", async () => {
  const s = setup();
  const d = deps({ runSurgeon: async (o) => (o.flag === "slow" ? new Promise<SurgeryResult>(() => undefined) : surgery(o.flag)) });
  let asks = 0;
  const out = await runFlags({
    target: s.target, entries: [entry("slow")], log: s.log, deps: d, runsDir: s.runsDir, limitsSec: { surgeon: 0.05 }, retryHeld: true,
    canStart: () => (++asks > 1 ? "late" : undefined),
  });
  assert.equal(asks, 2);
  assert.equal(out[0]!.status, "held");
  assert.equal(s.events.filter((e) => e.event === "flag_not_started").length, 1);
  assert.equal(s.events.filter((e) => e.event === "retry_flag").length, 0);
});
