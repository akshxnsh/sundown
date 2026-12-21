import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_OFF, loadOmegaSwitches } from "./omegaConfig.ts";

function cfg(content: unknown): string {
  const p = join(mkdtempSync(join(tmpdir(), "sundown-omega-")), "sundown.omega.json");
  writeFileSync(p, JSON.stringify(content));
  return p;
}

test("missing file -> ALL_OFF", () => {
  const p = join(mkdtempSync(join(tmpdir(), "sundown-omega-")), "sundown.omega.json");
  assert.deepEqual(loadOmegaSwitches(p, {}), ALL_OFF);
  assert.ok(Object.isFrozen(ALL_OFF));
});

test("SUNDOWN_OMEGA_OFF=1 -> ALL_OFF even when the file is all true, without reading it", () => {
  const all = { tirionWorker: true, runStore: true, courtGraph: true, scoutGraph: true, liveView: true };
  assert.deepEqual(loadOmegaSwitches(cfg(all), { SUNDOWN_OMEGA_OFF: "1" }), ALL_OFF);
  const bad = join(mkdtempSync(join(tmpdir(), "sundown-omega-")), "sundown.omega.json");
  writeFileSync(bad, "{not json");
  assert.deepEqual(loadOmegaSwitches(bad, { SUNDOWN_OMEGA_OFF: "1" }), ALL_OFF);
  assert.deepEqual(loadOmegaSwitches(cfg(all), {}), all);
});

test("sundown.omega.json has liveView true", () => {
  assert.equal(loadOmegaSwitches(join(process.cwd(), "sundown.omega.json"), {}).liveView, true);
});

test("unknown key throws", () => {
  assert.throws(() => loadOmegaSwitches(cfg({ x: true }), {}), /unknown key "x" in sundown.omega.json/);
});

test("non-boolean value throws naming the key", () => {
  assert.throws(() => loadOmegaSwitches(cfg({ runStore: "yes" }), {}), /runStore/);
});

test("switches are independent and missing keys default to false", () => {
  assert.deepEqual(loadOmegaSwitches(cfg({ scoutGraph: true }), {}), { ...ALL_OFF, scoutGraph: true });
});
