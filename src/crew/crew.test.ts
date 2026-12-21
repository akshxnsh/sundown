import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSundownCrew } from "./crew.ts";
import { Pacer } from "./pacing.ts";
import { NeedsInputError } from "./steps.ts";
import type { StepDeps, StepLog } from "./steps.ts";
import { msUntilLocalTime, resumeRun, startRun } from "../cli/run.ts";
import type { RunEnv } from "../cli/run.ts";
import { readLog } from "../log.ts";
import type { CourtVerdict, QueueEntry, SurgeryResult } from "../types.ts";

const STEPS = ["scout", "surgeon", "testMedic", "court", "report"] as const;
type StepName = (typeof STEPS)[number];

const entry = (flag: string, decision: QueueEntry["decision"] = "queued"): QueueEntry => ({
  repo: "t", flag, decision, evidence: [`flags.go:${flag}`], baselineTests: [],
});
const surgery = (flag: string): SurgeryResult => ({ branch: `sundown/${flag}`, tirionSessionId: "sess-12345678", filesChanged: ["a.go"], linesRemoved: 3, linesAdded: 1, tirionOk: true });
const ready: CourtVerdict = { outcome: "ready", attempt: 1, checks: [] };
const NOW = new Date("2026-12-19T10:00:00Z");

function setup(over: { entries?: QueueEntry[]; killAt?: StepName; kills?: number; deps?: Partial<StepDeps> } = {}) {
  const runsRoot = mkdtempSync(join(tmpdir(), "crew-"));
  const effects: Record<string, number> = { scout: 0, surgeon: 0, testMedic: 0, court: 0, report: 0 };
  const arm = { at: over.killAt as StepName | undefined, left: over.kills ?? 0 };
  const maybeKill = (step: StepName) => {
    if (arm.at === step && arm.left > 0) {
      arm.left--;
      throw new Error(`simulated kill at ${step}`);
    }
  };
  let scoutCalls = 0;
  const deps: StepDeps = {
    runSurgeon: async (o) => {
      maybeKill("surgeon");
      effects.surgeon!++;
      return surgery(o.flag);
    },
    testFailure: async () => "boom",
    runTestMedic: async () => {
      maybeKill("testMedic");
      effects.testMedic!++;
      return { fixed: true };
    },
    runCourtLoop: async () => {
      maybeKill("court");
      effects.court!++;
      return ready;
    },
    report: async () => {
      maybeKill("report");
      effects.report!++;
      return { ok: true };
    },
    ...over.deps,
  };
  const env: RunEnv = {
    runsRoot,
    scout: async () => {
      scoutCalls++;
      return over.entries ?? [entry("alpha")];
    },
    makeDeps: () => deps,
    wrapLog: (log: StepLog): StepLog => ({
      write(e) {
        if (e.agent === "scout" && e.event === "step_result") {
          maybeKill("scout"); // dies before the step's side effect is recorded
          effects.scout!++;
        }
        return log.write(e);
      },
    }),
    target: { name: "t", repoDir: runsRoot, baseBranch: "main" },
    pacer: new Pacer({ maxCallsPerHour: 1000, cooldownSecBetweenFlags: 0, sleep: async () => undefined }),
    now: () => NOW,
  };
  const events = (runId: string) => readLog(join(runsRoot, "2026-12-19", `${runId}.jsonl`));
  return { env, effects, events, scoutCalls: () => scoutCalls, runsRoot };
}

test("the crew has five roles and four handoffs in order", () => {
  const c = defineSundownCrew();
  assert.deepEqual(c.roles.map((r) => r.name), ["Scout", "Surgeon", "Test Medic", "Court", "Night Editor"]);
  assert.deepEqual(c.handoffs.map((h) => `${h.from}>${h.to}`), ["scout>surgeon", "surgeon>testMedic", "testMedic>court", "court>nightEditor"]);
});

test("a clean run hands off between roles and logs run_summary", async () => {
  const s = setup({ entries: [entry("alpha"), entry("beta"), entry("gamma", "held")] });
  const r = await startRun(s.env, { targetName: "t", runId: "clean-run-1" });
  assert.deepEqual({ ...r }, { runId: "clean-run-1", queued: 2, ready: 2, held: 1, send_backs: 0, limit_pauses: 0, tirion_calls: 4, failed: 0 });
  const ev = s.events("clean-run-1");
  const handoffs = ev.filter((e) => e.event === "handoff" && e.flag === "alpha").map((e) => e.data);
  assert.deepEqual(handoffs, [
    { from: "scout", to: "surgeon" },
    { from: "surgeon", to: "testMedic" },
    { from: "testMedic", to: "court" },
    { from: "court", to: "nightEditor" },
  ]);
  const summary = ev.filter((e) => e.event === "run_summary");
  assert.equal(summary.length, 1);
  assert.deepEqual(summary[0]!.data, { queued: 2, ready: 2, held: 1, send_backs: 0, limit_pauses: 0, tirion_calls: 4 });
});

for (const step of STEPS) {
  test(`kill at ${step}: three kill/resume rounds leave every side effect exactly once`, async () => {
    const s = setup({ killAt: step, kills: 3 });
    const id = `kill-${step}`;
    let r = await startRun(s.env, { targetName: "t", runId: id });
    assert.equal(r.failed, 1);
    for (let round = 2; round <= 3; round++) {
      r = await resumeRun(s.env, { runId: id });
      assert.equal(r.failed, 1, `round ${round} is killed again`);
    }
    r = await resumeRun(s.env, { runId: id });
    assert.equal(r.failed, 0);
    assert.equal(r.ready, 1);
    assert.deepEqual(s.effects, { scout: 1, surgeon: 1, testMedic: 1, court: 1, report: 1 });
    assert.equal(s.scoutCalls(), 1);
    const resumes = s.events(id).filter((e) => e.event === "resume");
    if (step !== "scout") assert.ok(resumes.length > 0, "skipped steps are logged");
    const last = resumes[resumes.length - 1];
    if (last) assert.ok((last.data as { skipped: string[] }).skipped.every((n) => STEPS.indexOf(n as StepName) < STEPS.indexOf(step)));
  });
}

test("a held flag is not a failure", async () => {
  const s = setup({
    deps: {
      runSurgeon: async () => {
        throw new NeedsInputError("Tirion asked a question");
      },
    },
  });
  const r = await startRun(s.env, { targetName: "t", runId: "held-run-1" });
  assert.equal(r.failed, 0);
  assert.equal(r.held, 1);
  assert.equal(r.ready, 0);
});

test("--schedule waits until the local time and logs schedule_fire", async () => {
  const s = setup();
  let clock = new Date(2026, 11, 19, 22, 30, 0).getTime();
  const slept: number[] = [];
  s.env.now = () => new Date(clock);
  s.env.sleep = async (ms) => {
    slept.push(ms);
    clock += ms;
  };
  await startRun(s.env, { targetName: "t", runId: "sched-run-1", schedule: "23:00" });
  assert.equal(slept.reduce((a, b) => a + b, 0), 30 * 60_000);
  const logPath = join(s.runsRoot, "2026-12-19", "sched-run-1.jsonl");
  const names = readLog(logPath).map((e) => e.event);
  assert.ok(names.indexOf("schedule_fire") >= 0 && names.indexOf("schedule_fire") < names.indexOf("run_start"));
});

test("msUntilLocalTime rolls to tomorrow and rejects bad input", () => {
  const at = new Date(2026, 11, 19, 23, 30, 0);
  assert.equal(msUntilLocalTime("23:00", at), 23.5 * 3_600_000);
  assert.equal(msUntilLocalTime("23:45", at), 15 * 60_000);
  assert.throws(() => msUntilLocalTime("25:00", at));
  assert.throws(() => msUntilLocalTime("9:00", at));
});

test("resume rejects an unknown run and start rejects a repeated run id", async () => {
  const s = setup();
  await assert.rejects(resumeRun(s.env, { runId: "nope-run-1" }), /no run/);
  await startRun(s.env, { targetName: "t", runId: "dup-run-1" });
  await assert.rejects(startRun(s.env, { targetName: "t", runId: "dup-run-1" }), /already exists/);
  await assert.rejects(startRun(s.env, { targetName: "t", runId: "../x" }));
});
