import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadTargets } from "./config.ts";
import { readLogLines } from "../editor/facts.ts";
import { runEditor } from "../cli/editor.ts";
import { printableCounts } from "../cli/run.ts";

const dir = mkdtempSync(join(tmpdir(), "sundown-paths-"));
const outside = mkdtempSync(join(tmpdir(), "sundown-outside-"));
writeFileSync(join(outside, "x.yml"), "targets: {}\n");
writeFileSync(join(outside, "x.jsonl"), "");

test("loadTargets rejects .. and absolute paths outside the base", () => {
  assert.throws(() => loadTargets("../x.yml", dir), /escapes base/);
  assert.throws(() => loadTargets(join(outside, "x.yml"), dir), /escapes base/);
});

test("readLogLines rejects .. and absolute paths outside the base", () => {
  assert.throws(() => readLogLines("../x.jsonl", dir), /escapes base/);
  assert.throws(() => readLogLines(join(outside, "x.jsonl"), dir), /escapes base/);
});

test("runEditor rejects .. and absolute log paths outside cwd", () => {
  assert.throws(() => runEditor({ log: "../x.jsonl", out: "report", cwd: dir }), /escapes base/);
  assert.throws(() => runEditor({ log: join(outside, "x.jsonl"), out: "report", cwd: dir }), /escapes base/);
});

test("make-demo-log rejects .. and absolute directories", () => {
  const script = join(import.meta.dirname, "..", "..", "scripts", "make-demo-log.mjs");
  for (const arg of ["..", "../x", outside]) {
    const r = spawnSync(process.execPath, [script, arg], { cwd: dir, encoding: "utf8" });
    assert.notEqual(r.status, 0, arg);
  }
  const ok = spawnSync(process.execPath, [script, "night1"], { cwd: dir, encoding: "utf8" });
  assert.equal(ok.status, 0);
});

test("printableCounts keeps numbers and rejects odd run ids", () => {
  const c = { runId: "r-1", queued: 1, ready: 1, held: 0, send_backs: 0, limit_pauses: 0, tirion_calls: 2, failed: 0 };
  assert.deepEqual(printableCounts(c), c);
  assert.throws(() => printableCounts({ ...c, runId: "../x\n" }), /invalid run id/);
});
