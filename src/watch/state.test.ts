import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_BIN } from "../tools/bins.ts";
import { fakeEnv, startRun } from "../cli/run.ts";
import type { LogEvent } from "../types.ts";
import { reduceEvents } from "./state.ts";

const NOW = new Date("2026-12-21T02:00:00Z");
let n = 0;
function ev(event: string, flag?: string, data?: unknown, agent: LogEvent["agent"] = "system"): LogEvent {
  const ts = new Date(Date.UTC(2026, 11, 21, 1, 0, n++)).toISOString();
  return { ts, runId: "r1", agent, event, ...(flag ? { flag } : {}), ...(data !== undefined ? { data } : {}) };
}
const reduce = (events: LogEvent[], timelineMax?: number) => reduceEvents(events, { runId: "r1", now: NOW, ...(timelineMax ? { timelineMax } : {}) });

function git(cwd: string, ...args: string[]): void {
  execFileSync(GIT_BIN, ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, windowsHide: true });
}

function findLog(runsRoot: string, runId: string): string {
  for (const d of readdirSync(runsRoot)) {
    const p = join(runsRoot, d, `${runId}.jsonl`);
    if (existsSync(p)) return p;
  }
  throw new Error("log not found");
}

test("fake engine run reduces to one ready flag and no current step", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-watch-"));
  const repo = join(root, "repo");
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "flags.txt"), "fake_flag=on\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const runsRoot = join(root, "runs");
  process.env.FAKE_EDIT_FILE = "flags.txt";
  try {
    await startRun(fakeEnv({ runsRoot, repoDir: repo, effectsFile: join(root, "effects.jsonl") }), { targetName: "fake", runId: "watch-run-1" });
  } finally {
    delete process.env.FAKE_EDIT_FILE;
  }
  const events = readFileSync(findLog(runsRoot, "watch-run-1"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
  const s = reduceEvents(events, { runId: "watch-run-1", now: new Date(Date.now() + 1000) });
  assert.equal(s.flags.length, 1);
  assert.equal(s.flags[0]!.status, "ready");
  assert.equal(s.counts.ready, 1);
  assert.ok(s.counts.tirionCalls >= 1);
  assert.equal(s.current, undefined);
  assert.equal(s.ended?.reason, "run_summary");
  assert.ok(s.timeline.length > 0);
});

test("run_start gives startedAt and endAtIso; heartbeat sets phase", () => {
  const s = reduce([ev("run_start", undefined, { endAtIso: "2026-12-21T07:00:00.000Z" }), ev("heartbeat", undefined, { phase: "surgeon" })]);
  assert.equal(s.startedAt, "2026-12-21T01:00:00.000Z");
  assert.equal(s.endAtIso, "2026-12-21T07:00:00.000Z");
  assert.equal(s.phase, "surgeon");
  assert.equal(s.timeline.at(-1)!.text, "Still working: surgeon");
  assert.equal(s.elapsedSec, 3600);
});

test("step_start without a later step_done sets current with role; done clears it", () => {
  const open = reduce([ev("step_start", "f1", { step: "scout" }), ev("step_done", "f1", { step: "scout" }), ev("step_start", "f1", { name: "surgeon" })]);
  assert.deepEqual(open.current && { flag: open.current.flag, step: open.current.step, role: open.current.role }, { flag: "f1", step: "surgeon", role: "Surgeon" });
  assert.equal(open.flags[0]!.status, "running");
  const done = reduce([ev("step_start", "f1", { step: "surgeon" }), ev("step_done", "f1", { step: "surgeon" })]);
  assert.equal(done.current, undefined);
});

test("role names map steps", () => {
  const role = (step: string) => reduce([ev("step_start", "f", { step })]).current!.role;
  assert.equal(role("examine-foo"), "Scout");
  assert.equal(role("scout"), "Scout");
  assert.equal(role("testMedic"), "Test Medic");
  for (const s of ["court", "courtCheck", "courtVerdict"]) assert.equal(role(s), "Court");
  assert.equal(role("report"), "Night Editor");
});

test("current is undefined after run_summary or night_end", () => {
  assert.equal(reduce([ev("step_start", "f", { step: "court" }), ev("run_summary")]).current, undefined);
  const s = reduce([ev("step_start", "f", { step: "court" }), ev("night_end", undefined, { reason: "end_time" })]);
  assert.equal(s.current, undefined);
  assert.equal(s.ended?.reason, "end_time");
});

test("send_back raises sendBacks and attempt; timeline text names checks and pass", () => {
  const s = reduce([
    ev("step_start", "f", { step: "surgeon" }, "surgeon"),
    ev("step_done", "f", { step: "surgeon" }, "surgeon"),
    ev("send_back", "f", { attempt: 1, failedChecks: ["build", "sonar"] }, "court"),
    ev("step_start", "f", { step: "surgeon" }, "surgeon"),
  ]);
  assert.equal(s.flags[0]!.sendBacks, 1);
  assert.equal(s.flags[0]!.attempt, 2);
  assert.equal(s.counts.sendBacks, 1);
  assert.equal(s.timeline[2]!.text, "Court sent f back to Surgeon: build, sonar");
  assert.equal(s.timeline[3]!.text, "Surgeon started on f (pass 2)");
});

test("court_verdict sets status and reason; non-outcomes leave status", () => {
  const s = reduce([
    ev("court_verdict", "a", { outcome: "ready" }),
    ev("court_verdict", "b", { outcome: "held", reason: "build: broke" }),
    ev("court_verdict", "c", { outcome: "retry" }),
  ]);
  const by = Object.fromEntries(s.flags.map((f) => [f.flag, f]));
  assert.equal(by.a!.status, "ready");
  assert.equal(by.b!.status, "held");
  assert.equal(by.b!.reason, "build: broke");
  assert.equal(by.c!.status, "queued");
  assert.deepEqual([s.counts.ready, s.counts.held], [1, 1]);
});

test("step_failed, tirion_limited, limit_pause and night_end error go to errors", () => {
  const s = reduce([
    ev("step_failed", "f", { step: "surgeon", error: "boom" }),
    ev("tirion_limited", "f", { line: "limit hit" }),
    ev("limit_pause", undefined, { waitSec: 60 }),
    ev("night_end", undefined, { reason: "error", message: "killed" }),
    ev("night_end", undefined, { reason: "end_time" }),
  ]);
  assert.deepEqual(s.errors.map((e) => e.event), ["step_failed", "tirion_limited", "limit_pause", "night_end"]);
  assert.match(s.errors[0]!.text, /boom/);
  assert.equal(s.flags[0]!.status, "failed");
  assert.equal(s.counts.failed, 1);
  assert.equal(s.counts.limitPauses, 1);
});

test("restarts, tirion calls and handoff text", () => {
  const s = reduce([
    ev("supervisor_restart"),
    ev("run_resume"),
    ev("tirion_call", "f", undefined, "surgeon"),
    ev("handoff", "f", { from: "surgeon", to: "court" }),
    ev("mystery_event"),
  ]);
  assert.equal(s.counts.restarts, 2);
  assert.equal(s.counts.tirionCalls, 1);
  assert.deepEqual(s.timeline.slice(2).map((t) => t.text), ["Surgeon called Tirion for f", "Surgeon hands over to Court (f)", "Mystery event"]);
});

test("queue_entry fills scout and flag status", () => {
  const s = reduce([
    ev("queue_entry", "a", { repo: "r", decision: "queued" }, "scout"),
    ev("queue_entry", "b", { decision: "held", holdReason: "too big" }, "scout"),
  ]);
  assert.deepEqual(s.scout, { repo: "r", examined: 2, queued: 1, held: 1 });
  assert.equal(s.flags[1]!.status, "held");
  assert.equal(s.flags[1]!.reason, "too big");
});

test("prUrl kept only when it is a GitHub pull URL", () => {
  const good = "https://github.com/acme/repo.x/pull/12";
  const s = reduce([
    ev("step_done", "a", { step: "report", prUrl: good }),
    ev("court_verdict", "b", { outcome: "ready", prUrl: "https://gitlab.com/acme/repo/pull/1" }),
    ev("step_done", "c", { step: "report", prUrl: "https://github.com/acme/repo/pull/1/files" }),
  ]);
  const by = Object.fromEntries(s.flags.map((f) => [f.flag, f.prUrl]));
  assert.equal(by.a, good);
  assert.equal(by.b, undefined);
  assert.equal(by.c, undefined);
});

test("timelineMax keeps the last entries in order; odd data never throws", () => {
  const many = Array.from({ length: 10 }, (_, i) => ev(`e${i}`));
  assert.deepEqual(reduce(many, 3).timeline.map((t) => t.event), ["e7", "e8", "e9"]);
  assert.deepEqual(reduce(many, 3).timeline.map((t) => t.line), [8, 9, 10]);
  const odd = [ev("step_start", "f", "str"), ev("send_back", "f", [1]), ev("court_verdict", "f", null), ev("queue_entry", "f", 5), { ...ev("heartbeat"), data: { phase: 7 } }];
  assert.doesNotThrow(() => reduce(odd));
});

// The night of 2026-12-21 (omega-real-c3): Scout's scan steps carried the repo name in the flag slot, and Surgeon
// logged its own step_start/step_done next to the worker's.
test("older logs: scan steps are not flags and agent copies of step events add no lines", () => {
  const s = reduce([
    ev("run_start", undefined, { target: "mattermost" }),
    ev("scout_rank", undefined, { target: "mattermost", flags: [{ flag: "A" }, { flag: "B" }, { flag: "C" }] }, "scout"),
    ev("step_start", "mattermost", { step: "examine-000" }),
    ev("queue_entry", "A", { decision: "held", holdReason: "baseline not usable" }, "scout"),
    ev("step_done", "mattermost", { step: "examine-000" }),
    ev("step_start", "mattermost", { step: "examine-001" }),
    ev("queue_entry", "B", { decision: "queued" }, "scout"),
    ev("step_done", "mattermost", { step: "examine-001" }),
    ev("step_start", "B", { step: "surgeon" }),
    ev("step_start", "B", { branch: "sundown/B", baseBranch: "master" }, "surgeon"),
    ev("step_done", "B", { filesChanged: ["x"], linesRemoved: 4, linesAdded: 0 }, "surgeon"),
    ev("step_done", "B", { step: "surgeon" }),
  ]);
  assert.deepEqual(s.flags.map((f) => f.flag), ["A", "B"]);
  assert.deepEqual(s.flags.map((f) => f.repo), ["mattermost", "mattermost"]);
  assert.deepEqual(s.scout, { repo: "mattermost", examined: 2, total: 3, queued: 1, held: 1 });
  const texts = s.timeline.map((t) => t.text);
  assert.equal(texts.filter((t) => t === "Surgeon started on B").length, 1);
  assert.equal(texts.filter((t) => t === "Surgeon finished on B").length, 1);
  assert.ok(!texts.some((t) => t.includes("examine-") || /^Scout (started|finished) on mattermost/.test(t)));
  assert.equal(texts.filter((t) => t === "Scout started examining candidates in mattermost").length, 1);
  assert.equal(s.flags[0]!.attempt, undefined);
  assert.ok(s.errors.some((x) => x.text === "Scout held A: baseline not usable"));
});

test("current logs: scan steps carry the repo in data; Now shows the scan", () => {
  const s = reduce([ev("step_start", undefined, { step: "examine-004", repo: "mattermost" })]);
  assert.deepEqual(s.flags, []);
  assert.equal(s.current?.repo, "mattermost");
  assert.equal(s.current?.flag, undefined);
  assert.equal(s.scout?.repo, "mattermost");
});

test("plain sentences for court, sonar and tirion events; sonar per flag; retries and holds in errors", () => {
  const s = reduce([
    ev("step_start", "f", { step: "courtCheck" }),
    ev("lessons_used", "f", { count: 0 }, "surgeon"),
    ev("tirion_prompt", "f", { prompt: "Remove..." }, "surgeon"),
    ev("tirion_retry", "f", { attempt: 2, exitCode: 1 }, "surgeon"),
    ev("tirion_reply", "f", { exitCode: 0, durationMs: 118054 }, "surgeon"),
    ev("push", "f", { attempt: 1 }, "court"),
    ev("pr_opened", "f", { prNumber: 2, prUrl: "https://github.com/a/b/pull/2" }, "court"),
    ev("sonar_wait", "f", { headSha: "abc" }, "court"),
    ev("sonar_result", "f", { status: "OK", issueKeys: ["k1", "k2"], timedOut: false }, "court"),
    ev("court_verdict", "f", { outcome: "retry", attempt: 1, failedChecks: ["flagGone"], reason: "flagGone: still referenced" }, "court"),
    ev("pr_opened", "f", { prNumber: 2, prUrl: "https://github.com/a/b/pull/2" }, "court"),
  ]);
  assert.deepEqual(s.timeline.slice(1).map((t) => t.text), [
    "Surgeon found no past lessons for f",
    "Surgeon gave Tirion its instructions for f",
    "Tirion's try on f failed (exit code 1); retrying (attempt 2)",
    "Tirion replied on f after 1m 58s",
    "Court pushed the f branch",
    "Court opened PR #2 for f",
    "Waiting for SonarQube on PR #2",
    "SonarQube on PR #2: quality gate passed, 2 open issues",
    "Court asked for another pass on f (failed: flagGone)",
    "Court updated PR #2 for f",
  ]);
  assert.deepEqual(s.flags[0]!.sonar, { status: "OK", issues: 2 });
  assert.deepEqual(s.errors.map((x) => x.text), [
    "Tirion retried on f (attempt 2): the last try exited with code 1",
    "Court sent f back for pass 2: flagGone: still referenced",
  ]);
});

test("send-back marks the back edge live until Court looks again; system resume counts", () => {
  const s = reduce([
    ev("step_start", "f", { step: "courtVerdict" }),
    ev("send_back", "f", { attempt: 1, failedChecks: ["flagGone"] }, "court"),
    ev("step_done", "f", { step: "courtVerdict" }),
    ev("handoff", "f", { from: "courtVerdict", to: "surgeon", label: "Court sends the flag back to Surgeon with the reason" }),
    ev("resume", "f", { skipped: ["scout"], resumedAt: "surgeon" }),
    ev("resume", "f", { sessionId: "s1" }, "surgeon"),
  ]);
  assert.equal(s.flags[0]!.sentBackNow, true);
  assert.equal(s.graphFlag, "f");
  assert.equal(s.counts.resumes, 1);
  assert.ok(s.timeline.some((t) => t.text === "Court sends the flag back to Surgeon with the reason (f)"));
  const later = reduce([ev("step_start", "f", { step: "courtVerdict" }), ev("send_back", "f", {}, "court"), ev("step_start", "f", { step: "courtCheck" })]);
  assert.equal(later.flags[0]!.sentBackNow, false);
});

test("supervisor_restart reads as a worker-down line; the resume shows later on the same run with its own ts", () => {
  const s = reduce([
    ev("run_start"),
    ev("supervisor_restart", undefined, { attempt: 2, exitCode: 137, signal: null, backoffSec: 60, mode: "resume" }),
    ev("run_resume"),
  ]);
  const texts = s.timeline.map((t) => t.text);
  assert.ok(texts.includes("Worker down (exit 137), restarting in 60s (attempt 2)"));
  assert.ok(texts.includes("Run resumed after a restart"));
  assert.equal(s.runId, "r1");
  assert.ok(Date.parse(s.timeline[2]!.ts) > Date.parse(s.timeline[1]!.ts));
  assert.equal(s.ended, undefined);
});

test("supervisor_end ends the run at its ts", () => {
  const s = reduce([ev("run_start"), ev("supervisor_end", undefined, { reason: "done" })]);
  assert.equal(s.ended?.reason, "supervisor_end");
  assert.equal(s.ended?.at, s.timeline[1]!.ts);
});

test("totals are computed from the log", () => {
  const s = reduce([
    ev("run_start"),
    ev("court_verdict", "a", { outcome: "ready" }),
    ev("court_verdict", "b", { outcome: "held" }),
    ev("send_back", "c", {}, "court"),
  ]);
  const hours = Math.round(s.elapsedSec / 360) / 10;
  assert.ok(hours > 0);
  assert.deepEqual(s.totals, { hoursRunning: hours, prsReady: 1, flagsHeld: 1, sendBacks: 1, crashesSurvived: 0 });
});

test("a supervised crash has its down time and the steps skipped on resume", () => {
  const events = [
    ev("run_start"),
    ev("supervisor_restart"),
    ev("run_resume"),
    ev("resume", undefined, { skipped: ["examine-000", "examine-001"], resumedAt: "examine-002" }),
  ];
  const s = reduce(events);
  assert.deepEqual(s.crashes, [
    {
      downAt: events[1]!.ts,
      downSource: "supervisor",
      backAt: events[2]!.ts,
      downSec: 1,
      stepsRepeated: 0,
      stepsInterrupted: 0,
      stepsSkipped: 2,
      repeated: [],
    },
  ]);
  assert.equal(s.totals.crashesSurvived, 1);
});

test("a finished step started again after a crash counts once as repeated", () => {
  const events = [
    ev("step_start", "f", { step: "surgeon" }),
    ev("step_done", "f", { step: "surgeon" }),
    ev("run_resume"),
    ev("step_start", "f", { step: "surgeon" }),
    ev("step_start", "f", {}, "surgeon"),
  ];
  const c = reduce(events).crashes[0]!;
  assert.equal(c.downSource, "last_event");
  assert.equal(c.downAt, events[1]!.ts);
  assert.equal(c.stepsRepeated, 1);
  assert.equal(c.stepsInterrupted, 0);
  assert.deepEqual(c.repeated, ["f: surgeon"]);
  assert.equal(c.stepsSkipped, null);
});

test("a step in flight at the crash and started again counts as interrupted", () => {
  const s = reduce([ev("step_start", "f", { step: "surgeon" }), ev("supervisor_restart"), ev("run_resume"), ev("step_start", "f", { step: "surgeon" })]);
  assert.equal(s.crashes.length, 1);
  assert.equal(s.crashes[0]!.stepsInterrupted, 1);
  assert.equal(s.crashes[0]!.stepsRepeated, 0);
});

test("a Court send-back loop with no crash gives no crashes and no repeats", () => {
  const loop = [
    ev("step_start", "f", { step: "courtVerdict" }),
    ev("send_back", "f", {}, "court"),
    ev("step_done", "f", { step: "courtVerdict" }),
  ];
  assert.deepEqual(reduce([...loop, ev("step_start", "f", { step: "courtVerdict" })]).crashes, []);
  // the next pass of a step is new work even when a crash falls before it
  const crashed = reduce([...loop, ev("run_resume"), ev("step_start", "f", { step: "courtVerdict" })]);
  assert.equal(crashed.crashes[0]!.stepsRepeated, 0);
  assert.equal(crashed.crashes[0]!.stepsInterrupted, 0);
});

test("a restart with no run_resume yet is a pending crash", () => {
  const s = reduce([ev("run_start"), ev("supervisor_restart"), ev("supervisor_restart")]);
  assert.equal(s.crashes.length, 1);
  assert.equal(s.crashes[0]!.backAt, null);
  assert.equal(s.crashes[0]!.downSec, null);
  assert.equal(s.totals.crashesSurvived, 0);
});

test("no crash events gives no crashes", () => {
  const s = reduce([ev("run_start"), ev("step_start", "f", { step: "surgeon" })]);
  assert.deepEqual(s.crashes, []);
  assert.equal(s.totals.crashesSurvived, 0);
});

test("story: an ended night", () => {
  const s = reduce([ev("court_verdict", "a", { outcome: "ready" }), ev("night_end", undefined, { reason: "end_time" })]);
  assert.deepEqual(s.story, { text: "The night is over. Work was left, but no new flag could finish before the end time. 1 PR ready, 0 held." });
});

test("story: a run summary ending names no internal reason", () => {
  const s = reduce([ev("run_summary")]);
  assert.equal(s.story.text, "The run is over: 0 PRs ready, 0 held.");
});

test("story and timeline keep the night_end sentence after supervisor_end", () => {
  const s = reduce([ev("night_end", undefined, { reason: "repos_exhausted" }), ev("supervisor_end", undefined, { reason: "finished" })]);
  assert.equal(s.story.text, "The night is over. All flags are finished. 0 PRs ready, 0 held.");
  assert.equal(s.timeline[0]!.text, "Night ended: All flags are finished");
});

test("story: a Surgeon step", () => {
  const s = reduce([ev("run_start", undefined, { target: "r" }), ev("send_back", "f", {}, "court"), ev("step_start", "f", { step: "surgeon" })]);
  assert.deepEqual(s.story, { text: "Surgeon is rewriting f in r (pass 2, after a Court send-back)", ts: s.current!.since });
});

test("story: a scan", () => {
  const s = reduce([ev("scout_rank", undefined, { target: "r", flags: [{}, {}] }), ev("step_start", undefined, { step: "examine-000", repo: "r" })]);
  assert.equal(s.story.text, "Scout is examining candidates in r (0 of 2 done)");
});

const scanning = (repo: string) => ev("step_start", undefined, { step: "examine-001", repo });
const entry = (flag: string, decision = "held") => ev("queue_entry", flag, { decision }, "scout");
const topTen = Array.from({ length: 10 }, (_, i) => ({ flag: `F${i}` }));

test("scan count: the total is all ranked candidates, not the listed top 10", () => {
  const entries = Array.from({ length: 27 }, (_, i) => entry(`F${i}`, i % 2 ? "queued" : "held"));
  const s = reduce([ev("scout_rank", undefined, { target: "grafana-go", total: 47, flags: topTen }), ...entries, scanning("grafana-go")]);
  assert.equal(s.story.text, "Scout is examining candidates in grafana-go (27 of 47 done)");
  assert.equal(s.timeline[0]!.text, "Scout ranked 47 candidate flags in grafana-go");

  const old = reduce([ev("scout_rank", undefined, { target: "grafana-go", flags: topTen }), ...entries, scanning("grafana-go")]);
  assert.equal(old.story.text, "Scout is examining candidates in grafana-go");
  assert.equal(old.timeline[0]!.text, "Scout ranked the candidate flags in grafana-go");
  assert.equal(old.scout?.total, undefined);
});

test("scan count: no count when done would exceed the total", () => {
  const s = reduce([ev("scout_rank", undefined, { target: "r", total: 1 }), entry("A"), entry("B"), scanning("r")]);
  assert.equal(s.story.text, "Scout is examining candidates in r");
});

test("scan count: kept across a resume and a return to a repo; a second repo starts at 0", () => {
  const start = (repo: string) => ev("night_repo_start", undefined, { repo });
  const first = [start("one"), ev("scout_rank", undefined, { target: "one", total: 47, flags: topTen }), entry("A", "queued"), entry("B")];
  const resumed = [...first, ev("run_resume"), start("one"), entry("B"), scanning("one")];
  assert.deepEqual(reduce(resumed).scout, { repo: "one", examined: 2, total: 47, queued: 1, held: 1 });

  const second = [...resumed, ev("step_done", undefined, { step: "examine-001", repo: "one" }), start("two")];
  assert.deepEqual(reduce(second).scout, { repo: "two", examined: 0, queued: 0, held: 0 });
  const scanned = [...second, ev("scout_rank", undefined, { target: "two", total: 12, flags: topTen }), entry("A")];
  assert.deepEqual(reduce(scanned).scout, { repo: "two", examined: 1, total: 12, queued: 0, held: 1 });

  const back = reduce([...scanned, start("one"), entry("C"), scanning("one")]);
  assert.deepEqual(back.scout, { repo: "one", examined: 3, total: 47, queued: 1, held: 2 });
  assert.equal(back.story.text, "Scout is examining candidates in one (3 of 47 done)");
});

test("story: waiting for SonarQube", () => {
  const s = reduce([ev("step_start", "f", { step: "courtCheck" }), ev("step_done", "f", { step: "courtCheck" }), ev("sonar_wait", "f", { prNumber: 7 })]);
  assert.equal(s.story.text, "Waiting for SonarQube on PR #7");
});

test("story: no events", () => {
  assert.deepEqual(reduce([]).story, { text: "Waiting for the run to start" });
});

test("timeline follows a night with a crash, send-backs and a hold", () => {
  const why = "build: go test failed\n--- FAIL: TestIssuer (0.01s)\n    issuer_test.go:42: got nil\nFAIL\nexit status 1";
  const sendBack = (pass: number) => [
    ev("send_back_reason", "A", { reason: why }, "court"),
    ev("send_back", "A", { attempt: pass - 1, failedChecks: ["build"] }, "court"),
    ev("court_verdict", "A", { outcome: "retry", attempt: pass - 1, failedChecks: ["build"], reason: why }, "court"),
  ];
  const step = (name: string) => [ev("step_start", "A", { step: name }), ev("step_done", "A", { step: name })];
  const s = reduce([
    ev("run_start", undefined, { target: "cert-manager" }),
    ev("night_repo_start", undefined, { repo: "cert-manager" }),
    // written late, at restart time
    { ...ev("supervisor_start"), ts: "2026-12-21T01:59:00.000Z" },
    ev("queue_entry", "H", { decision: "held", holdReason: "too big" }, "scout"),
    ev("queue_entry", "A", { decision: "queued" }, "scout"),
    ev("queue_entry", "B", { decision: "queued" }, "scout"),
    ev("step_start", "A", { step: "surgeon" }),
    ev("tirion_prompt", "A", { prompt: "Remove..." }, "surgeon"),
    ev("supervisor_restart", undefined, { attempt: 1, exitCode: 1, backoffSec: 30, mode: "resume" }),
    ev("run_resume"),
    ev("resume", undefined, { skipped: ["scout"], resumedAt: "surgeon" }),
    ...step("surgeon"),
    ...step("courtCheck"),
    ev("pr_opened", "A", { prNumber: 3, prUrl: "https://github.com/a/b/pull/3" }, "court"),
    ...sendBack(2),
    ...step("surgeon"),
    ...sendBack(3),
    ...step("surgeon"),
    ...step("courtVerdict"),
    ev("court_verdict", "A", { outcome: "held", reason: why }, "court"),
    ev("night_repo_done", undefined, { repo: "cert-manager" }),
    ev("night_end", undefined, { reason: "end_time" }),
    ev("run_summary"),
    ev("supervisor_publish", undefined, { ok: true }),
    ev("supervisor_archive", undefined, { ok: true }),
    ev("supervisor_end", undefined, { reason: "finished", restarts: 1 }),
  ]);
  const texts = s.timeline.map((t) => t.text);
  const times = s.timeline.map((t) => Date.parse(t.ts));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(texts.filter((t) => t.includes("Worker down")).length, 1);
  assert.equal(texts.filter((t) => t === "Run resumed after a restart").length, 1);
  assert.ok(!texts.some((t) => /Supervisor start|Night repo|TestMedic summary/.test(t)));
  assert.equal(texts.filter((t) => t.startsWith("Court sent ") && t.includes(" back")).length, 2);
  assert.ok(!texts.some((t) => /[\r\n]/.test(t)));
  assert.deepEqual(texts.filter((t) => t.startsWith("Court held ")), ["Court held A: build: go test failed"]);
  assert.deepEqual(texts.slice(-3), ["Morning Report published", "Night log archived", "Night supervisor finished (1 restart)"]);
  assert.deepEqual(s.errors.map((x) => x.text), [
    "Scout held H: too big",
    `Court sent A back for pass 2: ${why}`,
    `Court sent A back for pass 3: ${why}`,
    `Court held A: ${why}`,
  ]);
});

test("a held step keeps the flag held through the report; a retry runs it again", () => {
  const step = (event: string, name: string) => ev(event, "f", { step: name });
  const held = [
    step("step_start", "courtCheck"),
    ev("sonar_wait", "f", { prNumber: 7 }),
    ev("flag_held", "f", { step: "courtCheck", reason: "step courtCheck over 5s" }),
    step("step_done", "courtCheck"),
    step("step_start", "report"),
    step("step_done", "report"),
  ];
  const s = reduce(held);
  assert.equal(s.flags[0]!.status, "held");
  assert.equal(s.flags[0]!.reason, "step courtCheck over 5s");
  assert.equal(s.flags[0]!.endedAt, held[2]!.ts);
  assert.equal(s.flags[0]!.sonar, undefined);
  assert.equal(s.counts.held, 1);
  assert.equal(s.current, undefined);

  const restored = reduce([ev("flag_held_restored", "f", { reason: "why" })]);
  assert.equal(restored.flags[0]!.status, "held");

  const again = reduce([...held, ev("retry_flag", "f", {}), step("step_start", "surgeon")]);
  assert.equal(again.flags[0]!.status, "running");
  assert.equal(again.flags[0]!.reason, undefined);
  assert.equal(again.flags[0]!.endedAt, undefined);
  assert.equal(again.counts.held, 0);
});

test("a usage-limit wait is the story until Tirion or a step is active again", () => {
  const step = ev("step_start", "f", { step: "surgeon" });
  const pause = ev("limit_pause", "f", { waitSec: 7200 });
  const at = (events: LogEvent[], afterSec: number) =>
    reduceEvents(events, { runId: "r1", now: new Date(Date.parse(pause.ts) + afterSec * 1000) }).story;
  assert.deepEqual(at([step, pause], 0), { text: "Waiting for the Claude usage limit (about 120 min left)", ts: pause.ts });
  assert.equal(at([step, pause, ev("heartbeat")], 3630).text, "Waiting for the Claude usage limit (about 60 min left)");
  assert.equal(at([step, pause], 9000).text, "Waiting for the Claude usage limit (about 0 min left)");
  for (const event of ["tirion_prompt", "tirion_reply"]) {
    assert.equal(at([step, pause, ev(event, "f")], 60).text, "Surgeon is rewriting f");
  }
  assert.equal(at([step, pause, ev("step_start", "f", { step: "testMedic" })], 60).text, "Test Medic is fixing the tests for f");
  assert.match(at([step, pause, ev("night_end", undefined, { reason: "end_time" })], 60).text, /^The night is over/);
});

test("a flag still running when the run or night ends is queued as not finished", () => {
  for (const end of [ev("run_summary"), ev("night_end", undefined, { reason: "end_time" }), ev("supervisor_end")]) {
    const s = reduce([ev("step_start", "f", { step: "surgeon" }), ev("court_verdict", "g", { outcome: "ready" }), end]);
    assert.deepEqual(s.flags.map((f) => [f.status, f.reason]), [["queued", "not finished when the run ended"], ["ready", undefined]]);
  }
  const resumed = reduce([ev("night_end", undefined, { reason: "error" }), ev("step_start", "f", { step: "surgeon" })]);
  assert.equal(resumed.flags[0]!.status, "running");
});

test("publish is set only by supervisor_publish and keeps a failure's reason", () => {
  assert.equal(reduce([ev("run_start")]).publish, undefined);
  const s = reduce([ev("supervisor_publish", undefined, { ok: true }), ev("supervisor_publish", undefined, { ok: false, reason: "push refused" })]);
  assert.deepEqual(s.publish, { ok: false, at: s.timeline[1]!.ts, reason: "push refused" });
});
