import test from "node:test";
import assert from "node:assert/strict";
import { startHeartbeat } from "./heartbeat.ts";
import type { NewLogEvent } from "../log.ts";

function setup() {
  const events: NewLogEvent[] = [];
  let t = 1000;
  let tick: (() => void) | undefined;
  let cleared = 0;
  let unrefd = false;
  const hb = startHeartbeat({
    log: { write: (e) => { events.push(e); } },
    intervalMs: 5000,
    now: () => t,
    setIntervalFn: (fn, ms) => {
      assert.equal(ms, 5000);
      tick = fn;
      return { unref: () => { unrefd = true; } };
    },
    clearIntervalFn: () => { cleared++; tick = undefined; },
  });
  return { events, hb, fire: (advanceMs: number) => { t += advanceMs; tick?.(); }, cleared: () => cleared, unrefd: () => unrefd };
}

test("heartbeat fires at the interval with phase and elapsedSec, timer unref'd", () => {
  const s = setup();
  assert.equal(s.unrefd(), true);
  s.fire(5000);
  assert.deepEqual(s.events, [{ agent: "system", event: "heartbeat", data: { phase: "running", elapsedSec: 5 } }]);
});

test("setPhase changes the next beat's phase and flag", () => {
  const s = setup();
  s.hb.setPhase("surgeon", "f1");
  s.fire(10_000);
  assert.deepEqual(s.events[0]!.data, { phase: "surgeon", flag: "f1", elapsedSec: 10 });
  s.hb.setPhase("limit_wait");
  s.fire(5000);
  assert.deepEqual(s.events[1]!.data, { phase: "limit_wait", elapsedSec: 15 });
});

test("stop ends the heartbeat", () => {
  const s = setup();
  s.hb.stop();
  s.hb.stop();
  assert.equal(s.cleared(), 1);
  s.fire(5000);
  assert.equal(s.events.length, 0);
});
