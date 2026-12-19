import { test } from "node:test";
import assert from "node:assert/strict";
import { runCourtLoop, verdictLogData } from "./courtLoop.ts";
import type { CourtLoopOpts } from "./courtLoop.ts";
import { fallbackReason } from "./reason.ts";
import type { Check } from "./court.ts";

const ok = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });
const pr = { number: 7, url: "https://example.test/pr/7", headSha: "abc123" };

function setup(over: Partial<CourtLoopOpts> = {}) {
  const events: any[] = [];
  const reasons: (string | undefined)[] = [];
  let medic = 0;
  const opts: CourtLoopOpts = {
    flag: "new_checkout",
    surgeon: async (r) => { reasons.push(r); },
    testMedic: async () => { medic++; },
    checks123: async () => [ok("boundaries"), ok("build"), ok("behaviour")],
    leftovers: async () => ok("leftovers"),
    flagGone: async () => ok("flagGone"),
    openPr: async () => pr,
    sonar: async () => ok("sonar"),
    reason: async (checks) => fallbackReason(checks),
    log: { write: (e) => { events.push(e); } },
    ...over,
  };
  return { opts, events, reasons, medicCount: () => medic };
}

test("resume with medicRan true skips surgeon and does not call testMedic again", async () => {
  const saved: any[] = [];
  const roles: string[] = [];
  const s = setup({
    checks123: async (role) => { roles.push(role); return [ok("boundaries"), ok("build"), ok("behaviour")]; },
    state: { load: () => ({ attempt: 1, medicRan: true, surgeonCommit: "a".repeat(40) }), save: (x) => { saved.push(x); } },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(s.medicCount(), 0);
  assert.equal(s.reasons.length, 0);
  assert.deepEqual(roles, ["testMedic"]);
  assert.ok(s.events.some((e) => e.event === "court_resume" && e.data.attempt === 1));
});

test("resume at attempt 2 with saved reason calls surgeon with it and respects maxRetries", async () => {
  let cleared = false;
  const failing: Check = { name: "leftovers", passed: false, detail: "still bad" };
  const s = setup({
    leftovers: async () => failing,
    state: { load: () => ({ attempt: 2, retryReason: "fix helper", medicRan: false, surgeonCommit: "a".repeat(40) }), save: () => {}, clear: () => { cleared = true; } },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(s.reasons[0], "fix helper");
  assert.equal(v.attempt, 3);
  assert.notEqual(v.outcome, "ready");
  assert.equal(s.reasons.length, 2, "attempts 2 and 3 only");
  assert.equal(cleared, true);
});

test("fresh run saves state and clears it on verdict", async () => {
  const saved: any[] = [];
  let cleared = false;
  const s = setup({ state: { load: () => undefined, save: (x) => { saved.push(x); }, clear: () => { cleared = true; } } });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(saved[0].attempt, 1);
  assert.equal(cleared, true);
  assert.ok(!s.events.some((e) => e.event === "court_resume"));
});

test("orphaned helper on attempt 1, fixed on attempt 2: ready with one send_back", async () => {
  let n = 0;
  const s = setup({
    leftovers: async () => (++n === 1 ? { name: "leftovers", passed: false, detail: "a.go:3 unused helper oldHelper" } : ok("leftovers")),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.equal(v.prUrl, pr.url);
  const sendBacks = s.events.filter((e) => e.event === "send_back");
  assert.equal(sendBacks.length, 1);
  assert.deepEqual(sendBacks[0].data.failedChecks, ["leftovers"]);
  assert.equal(s.reasons[0], undefined);
  assert.match(s.reasons[1]!, /oldHelper/);
});

test("three failures give held", async () => {
  const s = setup({ leftovers: async () => ({ name: "leftovers", passed: false, detail: "dead code" }) });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(v.attempt, 3);
  assert.equal(s.reasons.length, 3);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 2);
});

test("infra check is retried after a wait and passes on the second run", async () => {
  let n = 0;
  const sleeps: number[] = [];
  const s = setup({
    sleep: async (ms) => { sleeps.push(ms); },
    leftovers: async () => (++n === 1 ? { name: "leftovers", passed: false, infra: true, detail: "docker down" } : ok("leftovers")),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.deepEqual(sleeps, [60_000]);
  assert.deepEqual(s.events.filter((e) => e.event === "infra_retry").map((e) => e.data.check), ["leftovers"]);
  assert.equal(s.reasons.length, 1, "surgeon not rerun");
});

test("persistent infra failure retries twice then holds", async () => {
  let n = 0;
  const s = setup({ sleep: async () => {}, leftovers: async () => { n++; return { name: "leftovers", passed: false, infra: true, detail: "network down" }; } });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(n, 3);
  assert.equal(s.events.filter((e) => e.event === "infra_retry").length, 2);
});

test("sonar timeout is not retried", async () => {
  let n = 0;
  const s = setup({ sleep: async () => {}, sonar: async () => { n++; return { name: "sonar", passed: false, infra: true, timedOut: true, detail: "no gate result" }; } });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(n, 1);
  assert.equal(s.events.filter((e) => e.event === "infra_retry").length, 0);
});

test("verdictLogData carries reason, attempt and failedChecks", () => {
  const d = verdictLogData({ outcome: "held", attempt: 3, checks: [ok("build"), { name: "leftovers", passed: false, detail: "x".repeat(300) }] });
  assert.deepEqual(d.failedChecks, ["leftovers"]);
  assert.equal(d.attempt, 3);
  assert.equal(d.reason, `leftovers: ${"x".repeat(200)}`);
  assert.equal(verdictLogData({ outcome: "held", attempt: 1, checks: [], reasonForSurgeon: "why" }).reason, "why");
});

test("infra failure gives held without retry", async () => {
  const s = setup({ sleep: async () => {}, sonar: async () => ({ name: "sonar", passed: false, infra: true, timedOut: true, detail: "no gate result" }) });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(v.attempt, 1);
  assert.match(v.reasonForSurgeon!, /SonarQube timed out or was unavailable for head abc123/);
  assert.equal(v.prUrl, pr.url);
  assert.equal(s.reasons.length, 1);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 0);
});

test("logs push, pr_opened, sonar_wait, sonar_result and holds on sonar timeout keeping the pr url", async () => {
  const s = setup({
    sonar: async () => ({ name: "sonar", passed: false, infra: true, detail: "no gate result", sonarStatus: "PENDING", timedOut: true }),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.match(v.reasonForSurgeon!, /timed out or was unavailable for head abc123.*no gate result/);
  assert.equal(v.prUrl, pr.url);
  assert.deepEqual(s.events.map((e) => e.event), ["push", "pr_opened", "sonar_wait", "sonar_result", "court_timing", "sonar_timeout"]);
  assert.deepEqual(s.events[1].data, { prNumber: 7, prUrl: pr.url });
  assert.deepEqual(s.events[2].data, { headSha: "abc123" });
  assert.deepEqual(s.events[3].data, { status: "PENDING", issueKeys: [], timedOut: true });
});

test("UNAVAILABLE sonar gate is held with the unavailable reason", async () => {
  const s = setup({
    sonar: async () => ({ name: "sonar", passed: false, infra: true, detail: "gate status UNAVAILABLE: no gate result", sonarStatus: "UNAVAILABLE", timedOut: true }),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.match(v.reasonForSurgeon!, /unavailable for head abc123.*gate status UNAVAILABLE/);
  assert.equal(v.prUrl, pr.url);
});

test("onPr is called with the opened pr", async () => {
  const seen: string[] = [];
  const s = setup({ onPr: (p) => { seen.push(p.url); } });
  await runCourtLoop(s.opts);
  assert.deepEqual(seen, [pr.url]);
});

test("sonar red on attempt 1 sends back with issue keys", async () => {
  let n = 0;
  const s = setup({
    sonar: async () => (++n === 1
      ? { name: "sonar", passed: false, detail: "quality gate ERROR", sonarIssueKeys: ["AX-1", "AX-2"] }
      : ok("sonar")),
    reason: async () => "fix the smells",
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /AX-1/);
  assert.match(s.reasons[1]!, /AX-2/);
  assert.deepEqual(s.events.find((e) => e.event === "send_back").data.sonarIssueKeys, ["AX-1", "AX-2"]);
});

test("test medic runs again on attempt 2 when behaviour fails after a retry", async () => {
  let calls = 0;
  const bad = (): Check[] => [ok("boundaries"), ok("build"), { name: "behaviour", passed: false, detail: "FAIL TestA" }];
  const s = setup({
    checks123: async () => {
      calls++;
      if (calls === 1) return bad();
      if (calls === 2) return [ok("boundaries"), ok("build"), ok("behaviour")];
      if (calls === 3) return bad();
      return [ok("boundaries"), ok("build"), ok("behaviour")];
    },
    leftovers: (() => { let n = 0; return async () => (++n === 1 ? { name: "leftovers" as const, passed: false, detail: "unused const" } : ok("leftovers")); })(),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(s.medicCount(), 2);
  assert.equal(v.attempt, 2);
});

test("test medic runs once per flag and boundary breach by surgeon sends back", async () => {
  let calls = 0;
  const s = setup({
    checks123: async (role) => {
      calls++;
      if (calls === 1) return [ok("boundaries"), ok("build"), { name: "behaviour", passed: false, detail: "FAIL TestA" }];
      if (calls === 2) return [{ name: "boundaries", passed: false, detail: "surgeon may not touch test files: a_test.go" }];
      return [ok("boundaries"), ok("build"), ok("behaviour")];
    },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(s.medicCount(), 1);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /test files/);
});
