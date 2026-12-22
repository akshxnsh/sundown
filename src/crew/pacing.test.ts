import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LimitError, LimitNotCleared, Pacer, isLimitError, withLimitPause } from "./pacing.ts";
import { runFlags, withTimeLimit } from "./steps.ts";
import type { StepDeps } from "./steps.ts";
import { stepStorage } from "./stepAbort.ts";
import type { NewLogEvent } from "../log.ts";
import type { QueueEntry, SurgeryResult } from "../types.ts";

function fakeClock() {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; } };
}

test("withLimitPause does not call fn for a step that ran over its limit", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    stepStorage.run(controller.signal, () => withLimitPause(async () => ++calls, { log: { write: () => undefined } })),
    (e: Error) => e.message === "step stopped after its time limit" && !isLimitError(e.message),
  );
  assert.equal(calls, 0);
});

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

// ---- shared limit wall ----
const T0 = 1_000_000;
function wallClock() {
  let t = T0;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    set: (v: number) => { t = v; },
    sleep: async (ms: number) => {
      slept.push(ms);
      const target = t + ms;
      await Promise.resolve();
      t = Math.max(t, target);
    },
  };
}
const wallDir = () => mkdtempSync(join(tmpdir(), "wall-"));

test("a noted limit makes the next call wait on the wall without probing", async () => {
  const c = wallClock();
  const events: NewLogEvent[] = [];
  const p = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  p.attach({ storeRoot: wallDir(), log: { write: (e) => events.push(e) } });
  p.noteLimit(T0 + 600_000);
  let probes = 0;
  await withLimitPause(async () => { await p.beforeTirionCall(); probes++; return "ok"; }, { log: { write: () => undefined }, wall: p, sleep: c.sleep, now: c.now });
  assert.deepEqual(c.slept, [600_000]);
  assert.equal(probes, 1);
  assert.equal(events.filter((e) => e.event === "limit_wait").length, 1);
});

test("the total wait cap holds the flag with the limit reason and later flags are held at once", async () => {
  const c = wallClock();
  const events: NewLogEvent[] = [];
  const log = { write: (e: NewLogEvent) => events.push(e) };
  const p = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  let calls = 0;
  const d: StepDeps = {
    runSurgeon: async () => { calls++; throw new Error("usage limit hit"); },
    runCourtLoop: async () => ({ outcome: "ready", attempt: 1, checks: [] }),
    report: async () => ({ ok: true }),
  };
  const dir = wallDir();
  const target = { name: "t", repoDir: dir, baseBranch: "main" };
  const mk = (flag: string): QueueEntry => ({ repo: "t", flag, decision: "queued", evidence: [`f.go:${flag}`], baselineTests: [] });
  const out = await runFlags({ target, entries: [mk("a"), mk("b"), mk("c")], log, deps: d, runsDir: join(dir, "runs"), pacer: p, maxTotalWaitSec: 900, limit: { sleep: c.sleep, now: c.now, backoffSec: [600] } as never });
  assert.deepEqual(out.map((o) => o.reason), ["usage limit did not clear", "usage limit did not clear", "usage limit did not clear"]);
  assert.equal(calls, 2); // flag a twice (probe after the first wait); b and c never call Tirion
  assert.ok(events.some((e) => e.event === "limit_wall_exhausted"));
});

test("the wall is reloaded after a kill: waited out while in the future, ignored once passed, corrupt file ignored", () => {
  const dir = wallDir();
  const c = wallClock();
  const a = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  a.attach({ storeRoot: dir });
  a.noteLimit(T0 + 300_000);
  const b = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  b.attach({ storeRoot: dir });
  assert.equal(b.blockedUntil(), T0 + 300_000);
  assert.equal(b.waitedSec(), 300);
  c.set(T0 + 400_000);
  const late = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  late.attach({ storeRoot: dir });
  assert.equal(late.blockedUntil(), 0);
  assert.equal(late.waitedSec(), 300);
  writeFileSync(join(dir, "limit-wall.json"), "{not json");
  const bad = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  bad.attach({ storeRoot: dir });
  assert.equal(bad.blockedUntil(), 0);
});

test("a resumed Pacer waits out the remainder of a persisted wall", async () => {
  const dir = wallDir();
  const c = wallClock();
  new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now }).attach({ storeRoot: dir });
  const a = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  a.attach({ storeRoot: dir });
  a.noteLimit(T0 + 300_000);
  c.set(T0 + 100_000);
  const b = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  b.attach({ storeRoot: dir });
  await b.beforeTirionCall();
  assert.deepEqual(c.slept, [200_000]);
});

test("only one caller probes when the wall expires with three callers waiting", async () => {
  const c = wallClock();
  const p = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  p.noteLimit(T0 + 60_000);
  let firstSettled = false;
  let passedBeforeSettle = 0;
  const caller = async () => {
    await p.beforeTirionCall();
    if (!firstSettled) passedBeforeSettle++;
    await new Promise((r) => setTimeout(r, 10));
    firstSettled = true;
    p.settled();
  };
  await Promise.all([caller(), caller(), caller()]);
  assert.equal(passedBeforeSettle, 1);
});

test("when the probe hits the limit again, waiting callers wait again", async () => {
  const c = wallClock();
  const p = new Pacer({ maxCallsPerHour: 60, cooldownSecBetweenFlags: 0, sleep: c.sleep, now: c.now });
  p.noteLimit(T0 + 60_000);
  const order: string[] = [];
  const prober = (async () => {
    await p.beforeTirionCall();
    order.push("probe");
    await new Promise((r) => setTimeout(r, 10));
    p.noteLimit(c.now() + 120_000);
  })();
  const waiter = (async () => {
    await p.beforeTirionCall();
    order.push(`waiter@${c.now() - T0}`);
    p.settled();
  })();
  await Promise.all([prober, waiter]);
  assert.deepEqual(order, ["probe", "waiter@180000"]);
});
