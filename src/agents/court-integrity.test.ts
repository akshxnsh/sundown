import test from "node:test";
import assert from "node:assert/strict";
import { checkTestIntegrity, type Runner } from "./court.ts";

function diff(file: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 111..222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,9 +1,9 @@",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function runnerFor(file: string, patch: string): Runner {
  return async (cmd) => (cmd.includes("--name-only") ? { exitCode: 0, output: `${file}\nmain.go\n` } : { exitCode: 0, output: patch });
}

const o = { repoDir: ".", baseRef: "main", branch: "sundown/x" };
const FILE = "calc/calc_test.go";

test("small assertion churn passes and reports counts", async () => {
  const removed = ["\tt.Fatal(\"a\")", "\tt.Fatal(\"b\")", "\tassert.Equal(t, 1, 2)"];
  const added = ["\tt.Fatal(\"c\")", "\trequire.NoError(t, err)", "\tassert.True(t, ok)", "\tassert.True(t, ok2)"];
  const c = await checkTestIntegrity({ ...o, runner: runnerFor(FILE, diff(FILE, removed, added)) });
  assert.equal(c.name, "testIntegrity");
  assert.equal(c.passed, true);
  assert.match(c.detail, /3 removed, 4 added/);
});

test("weakened tests fail and name the file", async () => {
  const removed = Array.from({ length: 6 }, (_, i) => `\tassert.Equal(t, ${i}, x)`);
  const c = await checkTestIntegrity({ ...o, runner: runnerFor(FILE, diff(FILE, removed, ["\tt.Fatal(\"x\")"])) });
  assert.equal(c.passed, false);
  assert.match(c.detail, /test change weakens coverage: 6 assertions removed, 1 added; 0 tests removed/);
  assert.match(c.detail, /calc\/calc_test\.go/);
});

test("deleting one flag-off-only test is allowed, two are not", async () => {
  const one = ["func TestOff(t *testing.T) {", "\tassert.True(t, off)"];
  const ok = await checkTestIntegrity({ ...o, runner: runnerFor(FILE, diff(FILE, one, [])) });
  assert.equal(ok.passed, true);
  const two = [...one, "func TestOff2(t *testing.T) {", "\tassert.True(t, off2)"];
  const bad = await checkTestIntegrity({ ...o, runner: runnerFor(FILE, diff(FILE, two, [])) });
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /2 tests removed/);
});

test("no changed test file passes without a diff", async () => {
  const runner: Runner = async () => ({ exitCode: 0, output: "main.go\n" });
  const c = await checkTestIntegrity({ ...o, runner });
  assert.equal(c.passed, true);
});

test("limits are configurable", async () => {
  const removed = ["\tt.Fatal(\"a\")", "\tt.Fatal(\"b\")"];
  const c = await checkTestIntegrity({ ...o, maxNetRemoved: 1, runner: runnerFor(FILE, diff(FILE, removed, [])) });
  assert.equal(c.passed, false);
});
