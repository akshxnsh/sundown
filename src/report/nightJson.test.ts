import { test } from "node:test";
import assert from "node:assert/strict";
import { buildNightJson, holdPhrase, parseFailingTests, slug, testWords } from "./nightJson.ts";
import { mk, rehearsalSpecs, SETUP_FAILED_REASON } from "./testLog.ts";
import type { Spec } from "./testLog.ts";


const FULL: Spec[] = [
  ["10:00:00", "system", "run_start", undefined, { target: "repo-a" }],
  ["10:00:01", "scout", "queue_entry", "alpha", { decision: "queued", evidence: ["pkg/a.go:12", "age 817 days", "owner teamX"] }],
  ["10:00:01", "scout", "queue_entry", "dropped", { decision: "queued" }],
  ["10:00:01", "scout", "queue_entry", "gamma", { decision: "held", holdReason: "no baseline", evidence: ["a.go:3"] }],
  ["10:00:10", "system", "step_start", "alpha", { step: "scout" }],
  ["10:00:11", "surgeon", "tirion_call", "alpha"],
  ["10:05:00", "surgeon", "step_done", "alpha", { linesRemoved: 12, linesAdded: 2, filesChanged: ["x", "y"] }],
  ["10:10:00", "court", "pr_opened", "alpha", { prNumber: 7, prUrl: "https://github.com/o/r/pull/7" }],
  ["10:12:00", "court", "sonar_result", "alpha", { status: "OK", issueKeys: [], timedOut: false }],
  ["10:15:00", "court", "court_verdict", "alpha", { outcome: "ready", attempt: 1, failedChecks: [] }],
  ["10:15:30", "system", "limit_pause", undefined, { waitSec: 600, attempt: 1 }],
  ["10:20:00", "system", "run_start", undefined, { target: "repo-b" }],
  ["10:20:05", "scout", "queue_entry", "beta", { decision: "queued" }],
  ["10:21:00", "system", "step_start", "beta", { step: "scout" }],
  ["10:22:00", "court", "send_back", "beta", { attempt: 1, failedChecks: ["build"], sonarIssueKeys: ["K1"] }],
  ["10:40:00", "system", "resume", "beta", { skipped: ["scout"], resumedAt: "surgeon" }],
  ["10:45:00", "court", "court_verdict", "beta", { outcome: "held", attempt: 3, reason: "build broke" }],
  ["10:50:00", "system", "run_summary", undefined, { queued: 2, ready: 1, held: 2 }],
];

test("buildNightJson derives every section from a synthetic log", () => {
  const n = buildNightJson(mk(FULL), { version: "abc1234", rawLog: "../x.jsonl" });
  assert.equal(n.date, "2026-12-19");
  assert.equal(n.status, "completed_with_issues");
  assert.deepEqual(n.repos, ["repo-a", "repo-b"]);
  assert.deepEqual(n.tiles, { durationSec: 3000, flagsWorked: 2, prsReady: 1, held: 1, skipped: 1, interruptions: 1 });

  const [alpha, beta] = n.flags;
  assert.equal(alpha!.index, 1);
  assert.equal(alpha!.outcome, "ready");
  assert.equal(alpha!.repo, "repo-a");
  assert.equal(alpha!.prNumber, 7);
  assert.equal(alpha!.prLine, 8);
  assert.equal(alpha!.linesRemoved, 12);
  assert.equal(alpha!.filesChanged, 2);
  assert.equal(alpha!.tests, "passed");
  assert.deepEqual(alpha!.sonar, { gate: "passed", newIssues: 0 });
  assert.deepEqual(alpha!.details, { ageDays: 817, owner: "teamX", definedAt: "pkg/a.go:12", line: 2 });
  assert.equal(alpha!.slug, "alpha");

  assert.equal(beta!.outcome, "held");
  assert.equal(beta!.repo, "repo-b");
  assert.equal(beta!.holdReason, "build broke");
  assert.equal(beta!.sendBacks, 1);
  assert.equal(beta!.holdKey, "The build fails when the flag is removed");
  assert.equal(beta!.holdRest, ".");
  assert.equal(beta!.reasonLine, 17);

  assert.deepEqual(n.skipped, [{ repo: "repo-a", flag: "gamma", reason: "no baseline" }]);
  assert.deepEqual(n.gaps, [{ startIso: "2026-12-19T10:22:00Z", endIso: "2026-12-19T10:40:00Z" }]);
  assert.deepEqual(n.waits, [{ startIso: "2026-12-19T10:15:30Z", endIso: "2026-12-19T10:25:30.000Z", waitSec: 600 }]);
  assert.deepEqual(n.repoSwitches, [{ repo: "repo-b", atIso: "2026-12-19T10:20:00Z" }]);
  assert.deepEqual(n.run, { queued: 3, left: 1, tirionCalls: 1, sendBacks: 1, limitPauses: 1, limitWaitSec: 600, costUsd: null, endReason: null });
  assert.deepEqual(n.links, { rawLog: "../x.jsonl", config: null, version: "abc1234", commit: null, repoUrl: null });
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(n)));
});

test("a held flag keeps its failing tests, drops a cut-off fragment and names a key phrase", () => {
  const reason = "behaviour: failing tests: TestOAuthLogin_Redirect (touched units), TestOAuthLogin_Redirect/should_set_pkce_cookie (touched units), TestLo";
  const n = buildNightJson(mk([
    ["10:00:00", "system", "run_start", undefined, { target: "r" }],
    ["10:00:01", "scout", "queue_entry", "h", { decision: "queued" }],
    ["10:01:00", "surgeon", "tirion_call", "h"],
    ["10:02:00", "surgeon", "tirion_call", "h"],
    ["10:03:00", "testMedic", "tirion_call", "h"],
    ["10:04:00", "testMedic", "testMedic_summary", "h", { summary: "s" }],
    ["10:05:00", "court", "court_verdict", "h", { outcome: "held", attempt: 3, failedChecks: ["behaviour"], reason }],
  ]));
  const h = n.flags[0]!;
  assert.deepEqual(h.failingTests, ["TestOAuthLogin_Redirect", "TestOAuthLogin_Redirect/should_set_pkce_cookie"]);
  assert.equal(h.failingTruncated, true);
  assert.equal(h.holdKey, "OAuth login redirect tests fail");
  assert.equal(h.holdRest, " when the flag is removed.");
  assert.equal(h.surgeonPrompts, 2);
  assert.equal(h.testMedicRan, true);
  assert.equal(h.tests, "failed");
  assert.equal(h.reasonLine, 7);
});

test("failing-test parsing, key phrases and the reason table", () => {
  assert.deepEqual(parseFailingTests("failing tests: TestA (touched units), TestB (touched units)"), { tests: ["TestA", "TestB"], truncated: false });
  assert.deepEqual(parseFailingTests("failing tests: TestA (touched units), Tes"), { tests: ["TestA"], truncated: true });
  assert.deepEqual(parseFailingTests("nothing here"), { tests: [], truncated: false });
  assert.deepEqual(parseFailingTests(null), { tests: [], truncated: false });
  assert.equal(testWords("TestOAuthLogin_Redirect/sub"), "OAuth login redirect");
  assert.equal(testWords("TestSessionStore"), "Session store");
  assert.deepEqual(holdPhrase("build: exploded", null), { key: "The build fails when the flag is removed", rest: "." });
  assert.deepEqual(holdPhrase("something odd", null), { key: "something odd", rest: "" });
  assert.deepEqual(holdPhrase(null, null), { key: "No reason was recorded", rest: "." });
  assert.equal(slug("Foo.Bar_baz"), "foo-bar-baz");
});

test("scout-held flags are skipped, not worked", () => {
  const n = buildNightJson(mk([
    ["10:00:00", "system", "run_start", undefined, { target: "r" }],
    ["10:00:01", "scout", "queue_entry", "s1", { decision: "held", holdReason: "flag name not supported" }],
    ["10:00:01", "scout", "queue_entry", "s2", { decision: "held", holdReason: "flag name not supported" }],
    ["10:00:01", "scout", "queue_entry", "s3", { decision: "held" }],
    ["10:00:02", "scout", "queue_entry", "real", { decision: "queued" }],
    ["10:01:00", "surgeon", "tirion_call", "real"],
    ["10:02:00", "court", "court_verdict", "real", { outcome: "held", reason: "tests fail" }],
    ["10:03:00", "system", "run_summary", undefined, {}],
  ]));
  assert.equal(n.skipped.length, 3);
  assert.equal(n.skipped[2]!.reason, "no reason logged");
  assert.deepEqual(n.flags.map((f) => f.flag), ["real"]);
  assert.equal(n.tiles.flagsWorked, 1);
  assert.equal(n.tiles.skipped, 3);
});

test("two repos, a night_end event and cost are read from the log", () => {
  const n = buildNightJson(mk([
    ["10:00:00", "system", "run_start", undefined, { target: "a" }],
    ["10:01:00", "system", "run_start", undefined, { target: "b" }],
    ["10:02:00", "system", "night_end", undefined, { reason: "end_time", endAtIso: "2026-12-19T10:02:00Z", reposDone: ["a"], reposNotDone: ["b"] }],
  ]));
  assert.deepEqual(n.repos, ["a", "b"]);
  assert.equal(n.run.endReason, "end_time");
  assert.equal(n.flags.length, 0);
  assert.equal(n.status, "completed");
});

test("buildNightJson reports null for data the log does not hold", () => {
  const n = buildNightJson(mk([["10:00:00", "court", "court_verdict", "solo", { outcome: "ready" }]]));
  assert.equal(n.status, "stopped");
  assert.deepEqual(n.repos, []);
  const f = n.flags[0]!;
  assert.equal(f.prUrl, null);
  assert.equal(f.prNumber, null);
  assert.equal(f.linesRemoved, null);
  assert.equal(f.tests, null);
  assert.deepEqual(f.sonar, { gate: null, newIssues: null });
  assert.deepEqual(f.details, { ageDays: null, owner: null, definedAt: null, line: null });
  assert.equal(n.run.costUsd, null);
  assert.equal(n.run.queued, null);
  assert.deepEqual(n.links, { rawLog: null, config: null, version: null, commit: null, repoUrl: null });

  const empty = buildNightJson([]);
  assert.equal(empty.date, null);
  assert.equal(empty.status, "stopped");
  assert.equal(empty.tiles.durationSec, null);
  assert.equal(empty.startIso, null);
  assert.equal(empty.run.tirionCalls, null);
  assert.deepEqual(empty.flags, []);
});

test("failed steps become failed flags and a supervisor restart is an interruption", () => {
  const failed = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "f", { step: "surgeon" }],
    ["10:01:00", "system", "step_failed", "f", { error: "boom" }],
    ["10:02:00", "system", "run_summary", undefined, {}],
  ]));
  assert.equal(failed.flags[0]!.outcome, "failed");
  assert.equal(failed.flags[0]!.holdReason, "boom");
  assert.equal(failed.tiles.held, 1);

  const n = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "a"],
    ["10:10:00", "system", "supervisor_restart"],
    ["10:11:00", "court", "court_verdict", "a", { outcome: "ready" }],
  ]));
  assert.equal(n.tiles.interruptions, 1);
  assert.equal(n.gaps.length, 1);
});

test("one plug-pull is one interruption and one gap", () => {
  const n = buildNightJson(mk(rehearsalSpecs()));
  assert.equal(n.tiles.interruptions, 1);
  assert.deepEqual(n.gaps, [{ startIso: "2026-12-19T09:07:00Z", endIso: "2026-12-19T09:10:30Z" }]);
});

test("two separate supervised crashes are two interruptions", () => {
  const crash = (at: string): Spec[] => [
    [`${at}:00`, "system", "supervisor_restart"],
    [`${at}:10`, "system", "run_resume"],
    [`${at}:20`, "system", "resume", "a", { skipped: ["scout"], resumedAt: "surgeon" }],
  ];
  const n = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "a"],
    ...crash("10:10"),
    ["10:15:00", "surgeon", "step_done", "a"],
    ...crash("10:20"),
  ]));
  assert.equal(n.tiles.interruptions, 2);
  assert.deepEqual(n.gaps, [
    { startIso: "2026-12-19T10:00:00Z", endIso: "2026-12-19T10:10:10Z" },
    { startIso: "2026-12-19T10:15:00Z", endIso: "2026-12-19T10:20:10Z" },
  ]);
});

test("an unsupervised or legacy resume still counts once", () => {
  const skipResume: Spec = ["10:10:01", "system", "resume", "a", { skipped: ["scout"], resumedAt: "surgeon" }];
  const legacy = buildNightJson(mk([["10:00:00", "system", "step_start", "a"], skipResume]));
  assert.equal(legacy.tiles.interruptions, 1);
  assert.equal(legacy.gaps.length, 1);

  const unsupervised = buildNightJson(mk([["10:00:00", "system", "step_start", "a"], ["10:10:00", "system", "run_resume"], skipResume]));
  assert.equal(unsupervised.tiles.interruptions, 1);
  assert.deepEqual(unsupervised.gaps, [{ startIso: "2026-12-19T10:00:00Z", endIso: "2026-12-19T10:10:00Z" }]);
});

test("a behaviour hold whose tests never ran says so, unless some test also ran and failed", () => {
  const held = (reason: string) => buildNightJson(mk([["10:00:00", "court", "court_verdict", "h", { outcome: "held", reason }]])).flags[0]!;
  const notRun = held(SETUP_FAILED_REASON);
  assert.equal(notRun.outcome, "held");
  assert.equal(notRun.holdKey, "Tests could not be run");
  assert.equal(notRun.holdRest, ".");
  assert.equal(notRun.holdReason, SETUP_FAILED_REASON);
  assert.equal(held("behaviour: FAIL\tpkg/a [build failed]").holdKey, "Tests could not be run");

  assert.equal(held(`${SETUP_FAILED_REASON}\n--- FAIL: TestX (0.00s)`).holdKey, "Tests fail when the flag is removed");
  assert.equal(held(`${SETUP_FAILED_REASON}\nfailing tests: TestServing (touched units)`).holdKey, "Serving tests fail");
  assert.equal(held("behaviour: touched units: failed").holdKey, "Tests fail when the flag is removed");
});

test("a kill between flags is one interruption", () => {
  const n = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "a"],
    ["10:05:00", "surgeon", "step_done", "a"],
    ["10:10:00", "system", "supervisor_restart"],
    ["10:10:30", "system", "run_resume"],
    ["10:11:00", "system", "step_start", "b"],
  ]));
  assert.equal(n.tiles.interruptions, 1);
  assert.deepEqual(n.gaps, [{ startIso: "2026-12-19T10:05:00Z", endIso: "2026-12-19T10:10:30Z" }]);
});

test("three kills are three interruptions, even with no progress between the first two", () => {
  const crash = (at: string): Spec[] => [
    [`${at}:00`, "system", "supervisor_restart"],
    [`${at}:10`, "system", "run_resume"],
    [`${at}:20`, "system", "resume", "a", { skipped: ["scout"], resumedAt: "surgeon" }],
  ];
  const n = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "a"],
    ...crash("10:10"),
    ...crash("10:20"),
    ["10:25:00", "surgeon", "step_done", "a"],
    ...crash("10:30"),
  ]));
  assert.equal(n.tiles.interruptions, 3);
  assert.equal(n.gaps.length, 3);
});

const SENT_BACK_READY: Spec[] = [
  ["10:00:00", "system", "run_start", undefined, { target: "r" }],
  ["10:00:01", "scout", "queue_entry", "sb", { decision: "queued" }],
  ["10:01:00", "surgeon", "tirion_call", "sb"],
  ["10:02:00", "court", "send_back", "sb", { attempt: 1, failedChecks: ["build"] }],
  ["10:03:00", "court", "court_verdict", "sb", { outcome: "ready", attempt: 2 }],
];

test("a send-back that ends ready is not an issue", () => {
  const n = buildNightJson(mk([...SENT_BACK_READY, ["10:04:00", "system", "run_summary", undefined, {}]]));
  assert.equal(n.run.sendBacks, 1);
  assert.equal(n.tiles.interruptions, 0);
  assert.equal(n.tiles.held, 0);
  assert.equal(n.status, "completed");
});

test("a send-back night with a held flag is still completed_with_issues", () => {
  const n = buildNightJson(mk([
    ...SENT_BACK_READY,
    ["10:03:30", "scout", "queue_entry", "hd", { decision: "queued" }],
    ["10:03:40", "court", "court_verdict", "hd", { outcome: "held", reason: "tests fail" }],
    ["10:04:00", "system", "run_summary", undefined, {}],
  ]));
  assert.equal(n.tiles.held, 1);
  assert.equal(n.status, "completed_with_issues");
});
