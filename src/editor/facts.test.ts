import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "../types.ts";
import { buildFacts, readLogLines } from "./facts.ts";

type Spec = [agent: LogEvent["agent"], event: string, flag?: string, data?: unknown, costUsd?: number];

const SPECS: Spec[] = [
  ["scout", "queue_entry", "a", { decision: "queued" }], // 1
  ["scout", "queue_entry", "b", { decision: "queued" }], // 2
  ["scout", "queue_entry", "c", { decision: "queued" }], // 3
  ["scout", "queue_entry", "d", { decision: "queued" }], // 4
  ["system", "step_start", "a", { step: "surgeon" }], // 5
  ["surgeon", "tirion_prompt", "a", { lessons: ["l1"] }], // 6
  ["surgeon", "step_done", "a", { tirionSessionId: "s1", linesRemoved: 10, linesAdded: 2, filesChanged: ["x", "y"] }, 0.5], // 7
  ["court", "send_back", "a", { attempt: 1, failedChecks: ["sonar"], sonarIssueKeys: ["K1"] }], // 8
  ["surgeon", "tirion_prompt", "a", {}], // 9
  ["surgeon", "step_done", "a", { tirionSessionId: "s2", linesRemoved: 12, linesAdded: 3, filesChanged: ["x", "y", "z"] }, 0.7], // 10
  ["court", "pr_opened", "a", { prNumber: 1, prUrl: "https://example.test/pr/1" }], // 11
  ["court", "court_verdict", "a", { outcome: "ready" }], // 12
  ["system", "limit_pause", undefined, { waitSec: 60, attempt: 1 }], // 13
  ["system", "step_start", "b", { step: "surgeon" }], // 14
  ["surgeon", "step_done", "b", { tirionSessionId: "s3", linesRemoved: 4, linesAdded: 1, filesChanged: ["q"] }], // 15
  ["system", "flag_held", "b", { step: "court", reason: "build infra down" }], // 16
  ["system", "limit_pause", undefined, { waitSec: 30, attempt: 2 }], // 17
  ["system", "step_start", "c", { step: "surgeon" }], // 18
  ["surgeon", "tirion_prompt", "c", {}], // 19
  ["system", "step_failed", "c", { step: "surgeon", error: "boom" }], // 20
  ["system", "resume", undefined, { skipped: ["scout"], resumedAt: "surgeon" }], // 21
  ...Array.from({ length: 9 }, (): Spec => ["system", "heartbeat"]), // 22..30
];

const events: LogEvent[] = SPECS.map(([agent, event, flag, data, costUsd], i) => ({
  ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 10)).toISOString(),
  runId: "r1",
  agent,
  event,
  ...(flag ? { flag } : {}),
  ...(data !== undefined ? { data } : {}),
  ...(costUsd !== undefined ? { costUsd } : {}),
}));

test("lesson_written events are counted as lessonsLearned", () => {
  const mk = (event: string, flag: string): LogEvent => ({ ts: "2026-01-01T00:00:00.000Z", runId: "r1", agent: "court", event, flag });
  const f = buildFacts([mk("lesson_written", "z"), mk("lesson_written", "z"), mk("flag_held", "z")]);
  assert.equal(f.flags.find((x) => x.flag === "z")!.lessonsLearned, 2);
});

test("fixture has 30 lines", () => assert.equal(events.length, 30));

test("buildFacts computes per-flag and night facts from a 30-line log", () => {
  const f = buildFacts(events.map((event, i) => ({ event, line: i + 1 })));
  const a = f.flags.find((x) => x.flag === "a")!;
  assert.equal(a.outcome, "ready");
  assert.equal(a.prUrl, "https://example.test/pr/1");
  assert.equal(a.linesRemoved, 12);
  assert.equal(a.linesAdded, 3);
  assert.equal(a.filesChanged, 3);
  assert.equal(a.retries, 1);
  assert.deepEqual(a.sendBacks, [{ attempt: 1, checks: ["sonar"], sonarKeys: ["K1"], line: 8 }]);
  assert.equal(a.costUsd, 1.2);
  assert.equal(a.durationSec, 70);
  assert.deepEqual(a.tirionSessionIds, ["s1", "s2"]);
  assert.equal(a.tirionCalls, 2);
  assert.ok(a.evidence.some((e) => e.line === 12));
  assert.equal(a.lessonsUsed, 1);
  assert.equal(a.lessonsLearned, 0);
  assert.equal(a.restoredHolds, 0);
  assert.deepEqual(a.handoffs, []);
  assert.deepEqual(f.sonar, { sendBacksWithKeys: 1, keysFound: ["K1"], keysFixed: ["K1"] });

  const b = f.flags.find((x) => x.flag === "b")!;
  assert.equal(b.outcome, "held");
  assert.equal(b.holdReason, "build infra down");
  assert.deepEqual(b.evidence, [{ line: 16 }]);

  const c = f.flags.find((x) => x.flag === "c")!;
  assert.equal(c.outcome, "failed");
  assert.equal(c.tirionCalls, 1);
  assert.deepEqual(c.evidence, [{ line: 20 }]);

  assert.equal(f.flags.length, 3);
  assert.deepEqual(
    { ready: f.totals.ready, held: f.totals.held, failed: f.totals.failed, linesRemoved: f.totals.linesRemoved },
    { ready: 1, held: 1, failed: 1, linesRemoved: 12 },
  );
  assert.equal(f.totals.costUsd, 1.2);
  assert.equal(f.totals.durationSec, 290);

  assert.deepEqual(f.restarts, [
    { at: events[20]!.ts, skipped: ["scout"], resumedAt: "surgeon", line: 21, evidence: [{ line: 21 }] },
  ]);
  assert.deepEqual(f.limitPauses, { count: 2, totalWaitSec: 90, evidence: [{ line: 13 }, { line: 17 }] });
  assert.deepEqual(f.queueLeft, { flags: ["d"], count: 1, evidence: [{ line: 4 }] });
});

test("handoffs, tirion calls by role and restored holds come from their events", () => {
  const ev = (agent: LogEvent["agent"], event: string, data?: unknown): LogEvent => ({
    ts: "2026-01-01T00:00:00.000Z",
    runId: "r",
    agent,
    event,
    flag: "z",
    ...(data !== undefined ? { data } : {}),
  });
  const f = buildFacts([
    ev("system", "handoff", { from: "scout", to: "surgeon" }),
    ev("surgeon", "tirion_call"),
    ev("testMedic", "tirion_call"),
    ev("surgeon", "tirion_call"),
    ev("court", "send_back", { attempt: 1, failedChecks: [], sonarIssueKeys: ["K9"] }),
    ev("system", "flag_held_restored", { reason: "x" }),
    ev("court", "court_verdict", { outcome: "held" }),
  ]);
  const z = f.flags[0]!;
  assert.deepEqual(z.handoffs, [{ from: "scout", to: "surgeon", line: 1 }]);
  assert.deepEqual(z.tirionCallsByRole, { surgeon: 2, testMedic: 1 });
  assert.equal(z.restoredHolds, 1);
  assert.deepEqual(f.sonar, { sendBacksWithKeys: 1, keysFound: ["K9"], keysFixed: [] });
});

test("court_verdict reason becomes the held reason", () => {
  const f = buildFacts([
    { ts: "2026-01-01T00:00:00.000Z", runId: "r", agent: "court", event: "court_verdict", flag: "z", data: { outcome: "held", reason: "leftovers: dead helper", attempt: 3, failedChecks: ["leftovers"] } } as LogEvent,
  ]);
  assert.equal(f.flags[0]!.holdReason, "leftovers: dead helper");
});

test("readLogLines keeps 1-based line numbers and skips blank lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "facts-"));
  try {
    const p = join(dir, "log.jsonl");
    const text = [events[0], events[1]].map((e) => JSON.stringify(e)).join("\n\n") + "\n";
    writeFileSync(p, text);
    const got = readLogLines(p, dir);
    assert.deepEqual(got.map((g) => g.line), [1, 3]);
    assert.equal(buildFacts(got).queueLeft.evidence[1]!.line, 3);
    assert.deepEqual(readLogLines(join(dir, "missing.jsonl"), dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readLogLines skips a half line and keeps later line numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "facts-"));
  try {
    const p = join(dir, "log.jsonl");
    writeFileSync(p, [JSON.stringify(events[0]), '{"ts":"2026', JSON.stringify(events[1]), '{"ts":'].join("\n"));
    assert.deepEqual(readLogLines(p, dir).map((g) => g.line), [1, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("night_end becomes nightEnd with its log line; no event means no field", () => {
  const mk = (event: string, data?: unknown): LogEvent => ({ ts: "2026-01-01T00:00:00.000Z", runId: "r", agent: "system", event, data });
  const got = buildFacts([mk("run_start"), mk("night_end", { reason: "end_time", endAtIso: "2026-01-01T07:00:00.000Z", reposDone: ["a"], reposNotDone: ["b"] })]);
  assert.deepEqual(got.nightEnd, { reason: "end_time", endAtIso: "2026-01-01T07:00:00.000Z", reposDone: ["a"], reposNotDone: ["b"], line: 2 });
  assert.equal("nightEnd" in buildFacts([mk("run_start")]), false);
});
