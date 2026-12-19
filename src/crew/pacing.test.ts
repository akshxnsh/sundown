import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LimitError, LimitNotCleared, Pacer, isLimitError, withLimitPause } from "./pacing.ts";
import { runFlags, withTimeLimit } from "./steps.ts";
import type { StepDeps } from "./steps.ts";
import type { NewLogEvent } from "../log.ts";
import type { QueueEntry, SurgeryResult } from "../types.ts";

function fakeClock() {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; } };
}

test("isLimitError recognises limit messages case-insensitively", () => {
  for (const m of ["Usage Limit hit", "RATE LIMIT", "limit reached", "Overloaded", "HTTP 429", "Try again later", "Quota exceeded"]) {
    assert.equal(isLimitError(m), true, m);
  }
  assert.equal(isLimitError("compile error in foo.go"), false);
  assert.equal(isLimitError("build 14290 ok"), false);
});

test("Pacer waits when the rolling hour is full and cools down between flags", async () => {
  const c = fakeClock();
  const p = new Pacer({ maxCallsPerHour: 2, cooldownSecBetweenFlags: 5, sleep: c.sleep, now: c.now });
  await p.beforeTirionCall();
  await p.beforeTirionCall();
  assert.deepEqual(c.slept, []);
  await p.beforeTirionCall();
  assert.deepEqual(c.slept, [3_600_000]);
  await p.betweenFlags();
  assert.equal(c.slept[1], 5000);
});

test("withLimitPause logs limit_pause, backs off and retries", async () => {
  const c = fakeClock();
  const events: NewLogEvent[] = [];
  let n = 0;
  const r = await withLimitPause(
    async () => {
      if (++n < 3) throw new Error("Rate limit reached");
      return "ok";
    },
    { log: { write: (e) => events.push(e) }, sleep: c.sleep },
  );
  assert.equal(r, "ok");
  assert.deepEqual(c.slept, [60_000, 300_000]);
  assert.deepEqual(events.map((e) => e.data), [{ waitSec: 60, attempt: 1 }, { waitSec: 300, attempt: 2 }]);
  assert.equal(events[0]!.event, "limit_pause");
});

test("withLimitPause does not retry other errors and treats a limit result as a limit", async () => {
  const c = fakeClock();
  const log = { write: () => undefined };
  await assert.rejects(withLimitPause(async () => { throw new Error("boom"); }, { log, sleep: c.sleep }), /boom/);
  assert.deepEqual(c.slept, []);
  let n = 0;
  const r = await withLimitPause(async () => ({ ok: ++n > 1, text: n > 1 ? "fine" : "stream error: overloaded" }), {
    log,
    sleep: c.sleep,
    resultError: (x) => (x.ok ? undefined : x.text),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(c.slept, [60_000]);
});

test("LimitError is a limit error and withLimitPause honours its resetAt", async () => {
  assert.equal(isLimitError(new LimitError().message), true);
  const c = fakeClock();
  const events: NewLogEvent[] = [];
  let n = 0;
  const r = await withLimitPause(
    async () => {
      if (++n === 1) throw new LimitError("hit", new Date(1_000_000));
      return "ok";
    },
    { log: { write: (e) => events.push(e) }, sleep: c.sleep, now: c.now, backoffSec: [5] },
  );
  assert.equal(r, "ok");
  assert.deepEqual(c.slept, [1_060_000]);
  assert.deepEqual(events[0]!.data, { waitSec: 1060, attempt: 1, until: new Date(1_060_000).toISOString() });
});

test("withLimitPause uses backoff for a LimitError without a future resetAt, and caps at maxWaitSec", async () => {
  const c = fakeClock();
  let n = 0;
  await withLimitPause(async () => { if (++n === 1) throw new LimitError("x"); return 1; }, { log: { write: () => undefined }, sleep: c.sleep, now: c.now, backoffSec: [7] });
  assert.deepEqual(c.slept, [7000]);
  await assert.rejects(
    withLimitPause(async () => { throw new LimitError("x", new Date(10_000_000)); }, { log: { write: () => undefined }, sleep: c.sleep, now: c.now, maxWaitSec: 100 }),
    LimitNotCleared,
  );
});

test("withLimitPause gives up after maxWaitSec", async () => {
  const c = fakeClock();
  await assert.rejects(
    withLimitPause(async () => { throw new Error("usage limit"); }, { log: { write: () => undefined }, sleep: c.sleep, backoffSec: [100], maxWaitSec: 250 }),
    (e: Error) => e instanceof LimitNotCleared && e.message === "usage limit did not clear",
  );
  assert.deepEqual(c.slept, [100_000, 100_000]);
});

test("time spent paused does not count against the step limit", async () => {
  const r = await withTimeLimit("surgeon", 0.1, async (timer) => {
    let n = 0;
    return withLimitPause(
      async () => {
        if (++n === 1) throw new Error("rate limit");
        return "done";
      },
      { log: { write: () => undefined }, timer, backoffSec: [1], sleep: () => new Promise<void>((res) => setTimeout(res, 300)) },
    );
  });
  assert.equal(r, "done");
});

test("a flag whose limit never clears is held and the next flag runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pace-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  const c = fakeClock();
  const entry = (flag: string): QueueEntry => ({ repo: "t", flag, decision: "queued", evidence: [], baselineTests: [] });
  const ok = (flag: string): SurgeryResult => ({ branch: `sundown/${flag}`, tirionSessionId: "sess-12345678", filesChanged: ["a"], linesRemoved: 1, linesAdded: 0, tirionOk: true });
  const deps: StepDeps = {
    runSurgeon: async (o) => { if (o.flag === "limited") throw new Error("429 too many"); return ok(o.flag); },
    runCourtLoop: async () => ({ outcome: "ready", attempt: 1, checks: [] }),
    report: async () => ({}),
  };
  const out = await runFlags({
    target: { name: "t", repoDir, baseBranch: "main" },
    entries: [entry("limited"), entry("other")],
    log: { write: () => undefined },
    deps,
    runsDir: join(dir, "runs"),
    limit: { sleep: c.sleep, backoffSec: [10], maxWaitSec: 25 },
  });
  assert.deepEqual(out, [{ flag: "limited", status: "held", reason: "usage limit did not clear" }, { flag: "other", status: "done" }]);
});
