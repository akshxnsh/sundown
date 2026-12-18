import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunLog } from "./log.ts";

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), "sundown-log-")), "nested", "log.jsonl");
}

test("writes two events and reads them back equal", () => {
  const log = createRunLog(tmpFile(), "run1");
  const a = log.write({ agent: "system", event: "step_start" });
  const b = log.write({ agent: "scout", event: "step_done", flag: "f", data: { n: 1 } });
  assert.deepEqual(log.read(), [a, b]);
  assert.equal(a.runId, "run1");
  assert.equal(new Date(a.ts).toISOString(), a.ts);
});

test("redacts secrets deeply", () => {
  const log = createRunLog(tmpFile(), "run1");
  const e = log.write({
    agent: "system",
    event: "x",
    data: { apiKey: "abc", ok: 1, nested: { password: "p", list: [{ GITHUB_TOKEN: "t" }] } },
  });
  assert.deepEqual(e.data, {
    apiKey: "[redacted]",
    ok: 1,
    nested: { password: "[redacted]", list: [{ GITHUB_TOKEN: "[redacted]" }] },
  });
  assert.ok(!JSON.stringify(log.read()).includes("abc"));
});

test("a second createRunLog appends rather than overwrites", () => {
  const f = tmpFile();
  createRunLog(f, "r1").write({ agent: "system", event: "one" });
  const second = createRunLog(f, "r2");
  second.write({ agent: "system", event: "two" });
  assert.deepEqual(second.read().map((e) => e.event), ["one", "two"]);
});
