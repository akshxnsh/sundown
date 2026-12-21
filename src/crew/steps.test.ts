import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Budget, NeedsInputError, StepTimeout, flagSteps, isRetryableHold, runFlags, withTimeLimit, limitFor, recheckScout } from "./steps.ts";
import { fallbackReason } from "../agents/reason.ts";
import type { Check } from "../agents/court.ts";
import type { OmegaSwitches } from "./omegaConfig.ts";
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

// ---- Court graph (Phase 3) ----
const GRAPH_ON: OmegaSwitches = { tirionWorker: false, runStore: false, courtGraph: true, scoutGraph: false, liveView: false };
const okCheck = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });
const redSonar = (keys: string[]): Check => ({ name: "sonar", passed: false, detail: "quality gate ERROR", sonarStatus: "ERROR", sonarIssueKeys: keys });
const gPr = { number: 7, url: "https://example.test/pr/7", headSha: "abc123" };

interface GraphScenario { reds?: number; behaviourFailsOnce?: boolean; scoutHold?: string; killFirst?: string }

/** Fake deps and fake court deps with call counters; `killFirst` makes the first call of that fake throw once. */
function graphHarness(sc: GraphScenario = {}) {
  const calls: Record<string, number> = {};
  const roles: string[] = [];
  const reasons: string[] = [];
  let killed = false;
  const hit = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
    if (sc.killFirst === name && !killed) { killed = true; throw new Error("killed"); }
  };
  let sonarCalls = 0;
  let behaviourDone = false;
  const d = deps({
    runSurgeon: async (o) => { hit("runSurgeon"); return surgery(o.flag); },
    retrySurgeon: async (c) => { hit("retrySurgeon"); reasons.push(c.retryReason); return surgery(c.entry.flag); },
    scoutRecheck: async () => { hit("scoutRecheck"); return sc.scoutHold; },
    report: async (c) => { hit("report"); d.reported.push(c.entry.flag); return { ok: true }; },
    court: {
      make: (ctx) => ({
        flag: ctx.entry.flag,
        log: ctx.log,
        sleep: async () => {},
        checks123: async (role) => {
          hit("checks123");
          roles.push(role);
          const bad = sc.behaviourFailsOnce && !behaviourDone && role === "surgeon";
          if (bad) behaviourDone = true;
          return [okCheck("boundaries"), okCheck("build"), bad ? { name: "behaviour", passed: false, detail: "FAIL TestX" } : okCheck("behaviour")];
        },
        leftovers: async () => { hit("leftovers"); return okCheck("leftovers"); },
        flagGone: async () => okCheck("flagGone"),
        openPr: async () => { hit("openPr"); return gPr; },
        sonar: async () => { sonarCalls++; return sonarCalls <= (sc.reds ?? 0) ? redSonar(["AZ1", "AZ2"]) : okCheck("sonar"); },
        reason: async (checks) => fallbackReason(checks),
        testMedic: async () => { hit("testMedic"); return {}; },
        ...(ctx.onPr ? { onPr: ctx.onPr } : {}),
      }),
    },
  });
  return { d, calls, roles, reasons };
}

const stepOrder = (events: NewLogEvent[]) => events.filter((e) => e.event === "step_start").map((e) => (e.data as { step: string }).step);
const runGraph = (s: ReturnType<typeof setup>, d: StepDeps, flag = "f") =>
  runFlags({ target: s.target, entries: [entry(flag)], log: s.log, deps: d, runsDir: s.runsDir, omega: GRAPH_ON, omegaExtras: {} });

test("graph: ready on pass 1 runs the steps in order with one omega handoff per edge taken", async () => {
  const s = setup();
  const h = graphHarness();
  const out = await runGraph(s, h.d);
  assert.deepEqual(out, [{ flag: "f", status: "done" }]);
  assert.deepEqual(stepOrder(s.events), ["scout", "surgeon", "courtCheck", "testMedic", "courtVerdict", "report"]);
  const handoffs = s.events.filter((e) => e.event === "handoff").map((e) => e.data as { from: string; to: string; source: string });
  assert.deepEqual(handoffs.map((x) => `${x.from}>${x.to}`), ["scout>surgeon", "surgeon>courtCheck", "courtCheck>testMedic", "testMedic>courtVerdict", "courtVerdict>report"]);
  assert.ok(handoffs.every((x) => x.source === "omega"));
  assert.equal(h.calls.testMedic, undefined);
});

test("graph: Sonar red on pass 1 and green on pass 2 runs Surgeon twice with the issue keys", async () => {
  const s = setup();
  const h = graphHarness({ reds: 1 });
  const out = await runGraph(s, h.d);
  assert.equal(out[0]!.status, "done");
  assert.equal(h.calls.runSurgeon, 1);
  assert.equal(h.calls.retrySurgeon, 1);
  assert.ok(h.reasons[0]!.includes("AZ1") && h.reasons[0]!.includes("AZ2"));
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 1);
  assert.equal(stepOrder(s.events).filter((n) => n === "surgeon").length, 2);
});

test("graph: three reds hold the flag, report runs once and the verdict is kept", async () => {
  const s = setup();
  const h = graphHarness({ reds: 3 });
  const out = await runGraph(s, h.d);
  assert.equal(out[0]!.status, "held");
  assert.equal(out[0]!.hold?.verdict?.outcome, "held");
  assert.equal(stepOrder(s.events).filter((n) => n === "report").length, 1);
  assert.equal(h.calls.report, undefined); // held flags skip the report body
  assert.equal(h.calls.retrySurgeon, 2);
});

test("graph: a behaviour failure runs Test Medic once and Court then checks as testMedic", async () => {
  const s = setup();
  const h = graphHarness({ behaviourFailsOnce: true });
  const out = await runGraph(s, h.d);
  assert.equal(out[0]!.status, "done");
  assert.equal(h.calls.testMedic, 1);
  assert.deepEqual(h.roles, ["surgeon", "testMedic"]);
});

test("graph: a held scout runs only scout and report", async () => {
  const s = setup();
  const h = graphHarness({ scoutHold: "flag already removed on the base branch" });
  const out = await runGraph(s, h.d);
  assert.equal(out[0]!.status, "held");
  assert.equal(out[0]!.reason, "flag already removed on the base branch");
  assert.deepEqual(stepOrder(s.events), ["scout", "report"]);
  assert.equal(h.calls.runSurgeon, undefined);
});

for (const kill of ["retrySurgeon", "openPr", "testMedic", "leftovers", "report"]) {
  test(`graph: a kill inside ${kill} resumes without repeating finished steps`, async () => {
    const sc = { reds: 1, behaviourFailsOnce: true };
    const clean = graphHarness(sc);
    const cleanOut = await runGraph(setup(), clean.d);
    const s = setup();
    const h = graphHarness({ ...sc, killFirst: kill });
    const first = await runGraph(s, h.d);
    assert.equal(first[0]!.status, "failed");
    const second = await runGraph(s, h.d);
    assert.deepEqual(second, cleanOut);
    for (const [name, n] of Object.entries(clean.calls)) assert.equal(h.calls[name], n + (name === kill || (kill === "leftovers" && name === "checks123") ? 1 : 0), name);
    assert.equal(s.events.filter((e) => e.event === "resume").length, 1);
  });
}

test("recheckScout holds a flag removed on the base branch or with an open PR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recheck-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "flags.go"), "var x = flagA\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const base = { repoDir: dir, baseBranch: "main", listOpen: async () => [] as string[] };
  assert.equal(await recheckScout({ ...base, flag: "flagA" }), undefined);
  assert.equal(await recheckScout({ ...base, flag: "flagGone" }), "flag already removed on the base branch");
  assert.match((await recheckScout({ ...base, flag: "flagA", listOpen: async () => ["sundown/flagA"] }))!, /pull request is already open/);
});
