import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunLog as createRunLogIn } from "./log.ts";

const root = mkdtempSync(join(tmpdir(), "sundown-log-"));
let n = 0;
function tmpFile(): string {
  return join(root, `case${n++}`, "nested", "log.jsonl");
}
const createRunLog = (f: string, id: string) => createRunLogIn(f, id, root);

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

test("keeps sonarIssueKeys and session ids visible, redacts exact secret names", () => {
  const log = createRunLog(tmpFile(), "run1");
  const e = log.write({
    agent: "system",
    event: "x",
    data: { sonarIssueKeys: ["K1"], sessionId: "s", tirionSessionId: "t", token: "x", myToken: "y", clientSecret: "z" },
  });
  assert.deepEqual(e.data, {
    sonarIssueKeys: ["K1"],
    sessionId: "s",
    tirionSessionId: "t",
    token: "[redacted]",
    myToken: "[redacted]",
    clientSecret: "[redacted]",
  });
});

test("rejects a log path outside the runs directory", () => {
  assert.throws(() => createRunLog(join(root, "..", "evil.jsonl"), "r"));
});

test("a second createRunLog appends rather than overwrites", () => {
  const f = tmpFile();
  createRunLog(f, "r1").write({ agent: "system", event: "one" });
  const second = createRunLog(f, "r2");
  second.write({ agent: "system", event: "two" });
  assert.deepEqual(second.read().map((e) => e.event), ["one", "two"]);
});
