import { test } from "node:test";
import assert from "node:assert/strict";
import type { LogLine } from "../editor/facts.ts";
import { buildNightJson } from "./nightJson.ts";

type Spec = [time: string, agent: string, event: string, flag?: string, data?: unknown];

function mk(specs: Spec[]): LogLine[] {
  return specs.map(([time, agent, event, flag, data], i) => ({
    line: i + 1,
    event: { ts: `2026-12-19T${time}Z`, runId: "r-1", agent: agent as LogLine["event"]["agent"], event, ...(flag ? { flag } : {}), ...(data !== undefined ? { data } : {}) },
  }));
}

const FULL: Spec[] = [
  ["10:00:00", "system", "run_start", undefined, { target: "repo-a" }],
  ["10:00:01", "scout", "queue_entry", "alpha", { decision: "queued" }],
  ["10:00:01", "scout", "queue_entry", "dropped", { decision: "queued" }],
  ["10:00:01", "scout", "queue_entry", "gamma", { decision: "held", holdReason: "no baseline", evidence: ["a.go:3"] }],
  ["10:00:10", "system", "step_start", "alpha", { step: "scout" }],
  ["10:00:11", "surgeon", "tirion_call", "alpha"],
  ["10:05:00", "surgeon", "step_done", "alpha", { linesRemoved: 12, linesAdded: 2, filesChanged: ["x", "y"] }],
  ["10:10:00", "court", "pr_opened", "alpha", { prUrl: "https://github.com/o/r/pull/7" }],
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
  const n = buildNightJson(mk(FULL), { lessons: [{ flag: "beta", check: "build", text: "run the build first" }, { flag: "zzz", check: "x", text: "general tip" }], version: "1.2.3" });
  assert.equal(n.date, "2026-12-19");
  assert.equal(n.status, "completed_with_issues");
  assert.deepEqual(n.repos, ["repo-a", "repo-b"]);
  assert.deepEqual(n.tiles, { durationSec: 3000, flagsProcessed: 2, prsReady: 1, held: 1, interruptionsRecovered: 1 });

  assert.equal(n.ready.length, 1);
  assert.deepEqual(n.ready[0], {
    repo: "repo-a", flag: "alpha", prUrl: "https://github.com/o/r/pull/7", linesRemoved: 12, filesChanged: 2,
    tests: "passed", court: "ready (attempt 1)", qualityGate: "OK",
  });

  const beta = n.held.find((h) => h.flag === "beta")!;
  assert.equal(beta.outcome, "held");
  assert.equal(beta.anchor, "held-beta");
  assert.equal(beta.repo, "repo-b");
  assert.equal(beta.reason, "build broke");
  assert.ok(beta.tried.some((t) => t.includes("failed build")));
  assert.ok(beta.evidence.includes("line 17"));
  assert.equal(n.held.length, 1);
  assert.deepEqual(n.skipped, [{ repo: "repo-a", flag: "gamma", reason: "no baseline" }]);
  assert.deepEqual(n.actions, ["Decide beta: build broke", "Review alpha"]);

  const kinds = n.timeline.segments.map((s) => s.kind);
  assert.ok(kinds.includes("repoSwitch") && kinds.includes("gap") && kinds.includes("wait") && kinds.includes("flag"));
  const gap = n.timeline.segments.find((s) => s.kind === "gap")!;
  assert.equal(gap.startIso, "2026-12-19T10:22:00Z");
  assert.equal(gap.endIso, "2026-12-19T10:40:00Z");
  assert.equal(gap.label, "interrupted → resumed");
  const wait = n.timeline.segments.find((s) => s.kind === "wait")!;
  assert.equal(wait.endIso, "2026-12-19T10:25:30.000Z");
  assert.equal(n.timeline.segments.find((s) => s.kind === "repoSwitch")!.repo, "repo-b");
  assert.equal(n.timeline.startIso, "2026-12-19T10:00:00Z");

  assert.deepEqual(n.quality.perRepo.find((q) => q.repo === "repo-a"), { repo: "repo-a", sonarFound: 0, sonarFixed: 0, tests: "1 passed, 0 failed", gate: "OK" });
  assert.equal(n.quality.perRepo.find((q) => q.repo === "repo-b")!.sonarFound, 1);

  assert.deepEqual(n.knowledge, [{ text: "run the build first", scope: "repo", repo: "repo-b" }, { text: "general tip", scope: "general" }]);
  assert.deepEqual(n.backlog, { queued: 3, remaining: ["dropped"] });
  assert.deepEqual(n.metrics, { costUsd: null, tirionCalls: 1, sendBacks: 1, limitPauses: 1, limitWaitSec: 600 });
  assert.deepEqual(n.links, { rawLog: null, config: null, version: "1.2.3" });
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(n)));
});

test("scout-held flags are skipped, not held, and never reach tiles or actions", () => {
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
  assert.deepEqual(n.held.map((h) => h.flag), ["real"]);
  assert.deepEqual(n.actions, ["Decide real: tests fail"]);
  assert.equal(n.tiles.flagsProcessed, 1);
  assert.equal(n.tiles.held, 1);
});

test("buildNightJson reports null for data the log does not hold", () => {
  const n = buildNightJson(mk([
    ["10:00:00", "court", "court_verdict", "solo", { outcome: "ready" }],
  ]));
  assert.equal(n.status, "stopped");
  assert.deepEqual(n.repos, []);
  assert.deepEqual(n.ready[0], { repo: null, flag: "solo", prUrl: null, linesRemoved: null, filesChanged: null, tests: null, court: "ready", qualityGate: null });
  assert.equal(n.metrics.costUsd, null);
  assert.equal(n.backlog.queued, null);
  assert.deepEqual(n.links, { rawLog: null, config: null, version: null });

  const empty = buildNightJson([]);
  assert.equal(empty.date, null);
  assert.equal(empty.status, "stopped");
  assert.equal(empty.tiles.durationSec, null);
  assert.equal(empty.timeline.startIso, null);
  assert.equal(empty.metrics.tirionCalls, null);
});

test("a clean finished night is completed and failed steps become failed cards", () => {
  const clean = buildNightJson(mk([
    ["10:00:00", "system", "run_start", undefined, { target: "r" }],
    ["10:01:00", "court", "court_verdict", "a", { outcome: "ready", attempt: 1, failedChecks: [] }],
    ["10:02:00", "system", "run_summary", undefined, {}],
  ]));
  assert.equal(clean.status, "completed");

  const failed = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "f", { step: "surgeon" }],
    ["10:01:00", "system", "step_failed", "f", { error: "boom" }],
    ["10:02:00", "system", "run_summary", undefined, {}],
  ]));
  assert.equal(failed.held[0]!.outcome, "failed");
  assert.equal(failed.held[0]!.reason, "boom");
  assert.equal(failed.tiles.held, 1);
});

test("supervisor_restart counts as an interruption and draws a gap", () => {
  const n = buildNightJson(mk([
    ["10:00:00", "system", "step_start", "a"],
    ["10:10:00", "system", "supervisor_restart"],
    ["10:11:00", "court", "court_verdict", "a", { outcome: "ready" }],
  ]));
  assert.equal(n.tiles.interruptionsRecovered, 1);
  assert.equal(n.timeline.segments.filter((s) => s.kind === "gap").length, 1);
  assert.equal(n.status, "stopped");
});
