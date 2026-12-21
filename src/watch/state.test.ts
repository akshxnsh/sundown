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

test("run_start gives startedAt, endAtIso and minHours; heartbeat sets phase", () => {
  const s = reduce([ev("run_start", undefined, { endAtIso: "2026-12-21T07:00:00.000Z", minHours: 6 }), ev("heartbeat", undefined, { phase: "waiting_for_min_length" })]);
  assert.equal(s.startedAt, "2026-12-21T01:00:00.000Z");
  assert.equal(s.endAtIso, "2026-12-21T07:00:00.000Z");
  assert.equal(s.minHours, 6);
  assert.equal(s.phase, "waiting_for_min_length");
  assert.equal(s.timeline.at(-1)!.text, "Heartbeat: waiting_for_min_length");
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
    ev("send_back", "f", { attempt: 1, failedChecks: ["build", "sonar"] }, "court"),
    ev("step_start", "f", { step: "surgeon" }, "surgeon"),
  ]);
  assert.equal(s.flags[0]!.sendBacks, 1);
  assert.equal(s.flags[0]!.attempt, 2);
  assert.equal(s.counts.sendBacks, 1);
  assert.equal(s.timeline[1]!.text, "Court sent f back: build, sonar");
  assert.equal(s.timeline[2]!.text, "Surgeon started on f (pass 2)");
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
  assert.deepEqual(s.timeline.slice(2).map((t) => t.text), ["Tirion call (surgeon)", "Handoff: Surgeon -> Court", "mystery_event"]);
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
