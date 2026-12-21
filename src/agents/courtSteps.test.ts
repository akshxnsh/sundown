import { test } from "node:test";
import assert from "node:assert/strict";
import { courtCheckStep, courtVerdictStep, testMedicStepV2 } from "./courtSteps.ts";
import type { CourtStepDeps } from "./courtSteps.ts";
import { runCourtLoop } from "./courtLoop.ts";
import { fallbackReason } from "./reason.ts";
import type { Check } from "./court.ts";

const ok = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });
const pr = { number: 7, url: "https://example.test/pr/7", headSha: "abc123" };
const pr2 = { number: 7, url: "https://example.test/pr/7", headSha: "def456" };
const sonarErr = (extra: Partial<Check> = {}): Check => ({ name: "sonar", passed: false, detail: "gate ERROR", sonarStatus: "ERROR", ...extra });

function setup(over: Partial<CourtStepDeps> = {}) {
  const events: any[] = [];
  const calls = { medic: [] as string[], roles: [] as string[], sonarShas: [] as string[], openPr: 0 };
  const deps: CourtStepDeps = {
    flag: "new_checkout",
    checks123: async (role) => { calls.roles.push(role); return [ok("boundaries"), ok("build"), ok("behaviour")]; },
    leftovers: async () => ok("leftovers"),
    flagGone: async () => ok("flagGone"),
    openPr: async () => (++calls.openPr === 1 ? pr : pr2),
    sonar: async (p) => { calls.sonarShas.push(p.headSha); return ok("sonar"); },
    reason: async (checks) => fallbackReason(checks),
    testMedic: async (out) => { calls.medic.push(out); },
    log: { write: (e) => { events.push(e); } },
    sleep: async () => {},
    ...over,
  };
  return { deps, events, calls };
}

async function runAll(d: CourtStepDeps, attempt = 1) {
  const check = await courtCheckStep(d, attempt);
  const medic = await testMedicStepV2(d, check);
  const verdict = await courtVerdictStep(d, check, medic);
  return { check, medic, verdict };
}

test("all checks pass and Sonar OK gives ready, again false, prUrl set", async () => {
  const s = setup();
  const { verdict, medic } = await runAll(s.deps);
  assert.equal(verdict.outcome, "ready");
  assert.equal(verdict.again, false);
  assert.equal(verdict.prUrl, pr.url);
  assert.equal(medic.ran, false);
  assert.equal(s.calls.medic.length, 0);
});

test("behaviour failure: Test Medic runs once, PR re-opened, checks rerun on the new head", async () => {
  let n = 0;
  const bad: Check = { name: "behaviour", passed: false, detail: "TestCheckout failed" };
  const s = setup({ checks123: async (role) => { s.calls.roles.push(role); return ++n === 1 ? [ok("boundaries"), ok("build"), bad] : [ok("boundaries"), ok("build"), ok("behaviour")]; } });
  const check = await courtCheckStep(s.deps, 1);
  assert.equal(check.behaviourFailure, "TestCheckout failed");
  const medic = await testMedicStepV2(s.deps, check);
  assert.deepEqual(s.calls.medic, ["TestCheckout failed"]);
  assert.deepEqual(medic, { ran: true, pr: pr2 });
  const v = await courtVerdictStep(s.deps, check, medic);
  assert.deepEqual(s.calls.roles, ["surgeon", "testMedic"]);
  assert.deepEqual(s.calls.sonarShas, ["def456"]);
  assert.equal(v.outcome, "ready");
});

test("no behaviour failure: Test Medic does not run", async () => {
  const s = setup();
  const check = await courtCheckStep(s.deps, 1);
  assert.equal(check.behaviourFailure, undefined);
  assert.deepEqual(await testMedicStepV2(s.deps, check), { ran: false });
  assert.equal(s.calls.medic.length, 0);
});

test("Sonar ERROR with issue keys at attempt 1 gives retry with the keys", async () => {
  const s = setup({ sonar: async () => sonarErr({ sonarIssueKeys: ["AZ1", "AZ2"] }) });
  const { verdict } = await runAll(s.deps, 1);
  assert.equal(verdict.outcome, "retry");
  assert.equal(verdict.again, true);
  assert.match(verdict.reasonForSurgeon!, /AZ1/);
  assert.match(verdict.reasonForSurgeon!, /AZ2/);
  const sent = s.events.filter((e) => e.event === "send_back");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].data.sonarIssueKeys, ["AZ1", "AZ2"]);
});

test("the same at attempt 3 with maxRetries 2 gives held", async () => {
  const s = setup({ maxRetries: 2, sonar: async () => sonarErr({ sonarIssueKeys: ["AZ1", "AZ2"] }) });
  const { verdict } = await runAll(s.deps, 3);
  assert.equal(verdict.outcome, "held");
  assert.equal(verdict.again, false);
});

test("Sonar infra failure twice gives two infra_retry events then held, same text as runCourtLoop", async () => {
  const infra = (): Check => ({ name: "sonar", passed: false, infra: true, detail: "SonarQube unreachable" });
  const s = setup({ sonar: async () => infra() });
  const { verdict } = await runAll(s.deps);
  assert.equal(s.events.filter((e) => e.event === "infra_retry").length, 2);
  assert.equal(verdict.outcome, "held");
  assert.equal(verdict.again, false);

  const loopEvents: any[] = [];
  const loop = await runCourtLoop({
    flag: "new_checkout", surgeon: async () => {}, testMedic: async () => {},
    checks123: async () => [ok("boundaries"), ok("build"), ok("behaviour")],
    leftovers: async () => ok("leftovers"), flagGone: async () => ok("flagGone"),
    openPr: async () => pr, sonar: async () => infra(), reason: async (c) => fallbackReason(c),
    log: { write: (e) => { loopEvents.push(e); } }, sleep: async () => {},
  });
  assert.equal(verdict.reasonForSurgeon, loop.reasonForSurgeon);
});

test("build failed: leftovers is skipped (build failed)", async () => {
  const s = setup({ checks123: async () => [ok("boundaries"), { name: "build", passed: false, detail: "compile error" }] });
  const { verdict } = await runAll(s.deps);
  const left = verdict.checks.find((c) => c.name === "leftovers");
  assert.equal(left?.skipped, true);
  assert.equal(left?.detail, "skipped (build failed)");
});

test("push, pr_opened, sonar_wait and sonar_result have the same data as runCourtLoop", async () => {
  const s = setup();
  await runAll(s.deps);
  const loopEvents: any[] = [];
  await runCourtLoop({
    flag: "new_checkout", surgeon: async () => {}, testMedic: async () => {},
    checks123: async () => [ok("boundaries"), ok("build"), ok("behaviour")],
    leftovers: async () => ok("leftovers"), flagGone: async () => ok("flagGone"),
    openPr: async () => pr, sonar: async () => ok("sonar"), reason: async (c) => fallbackReason(c),
    log: { write: (e) => { loopEvents.push(e); } }, sleep: async () => {},
  });
  for (const name of ["push", "pr_opened", "sonar_wait", "sonar_result"]) {
    const a = s.events.find((e) => e.event === name);
    const b = loopEvents.find((e) => e.event === name);
    assert.ok(a && b, name);
    assert.deepEqual(a, b, name);
  }
});
