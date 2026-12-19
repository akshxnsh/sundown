import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFileLineCol, stripLogTags, trimEndChars, trimStartChars } from "./text.ts";
import { safeWorkDir } from "./targets/config.ts";
import { createGoAdapter } from "./targets/go.ts";

function fast(fn: () => void): void {
  const t = performance.now();
  fn();
  assert.ok(performance.now() - t < 50, "too slow");
}

test("trimEndChars / trimStartChars", () => {
  assert.equal(trimEndChars("a//", "/"), "a");
  assert.equal(trimEndChars("///", "/"), "");
  assert.equal(trimStartChars("//a", "/"), "a");
  fast(() => trimEndChars("/".repeat(200000) + "x", "/"));
});

test("safeWorkDir trailing slashes are linear", () => {
  assert.equal(safeWorkDir("a/b///", "w"), "a/b");
  fast(() => safeWorkDir("x" + "/".repeat(200000), "w"));
});

test("go adapter workDir normalisation is linear", () => {
  const a = createGoAdapter({ workDir: "./server//" });
  assert.deepEqual(a.unitsFor(["server/x/y.go"]), ["./x"]);
  fast(() => createGoAdapter({ workDir: "/".repeat(200000) + "x" }));
});

test("stripLogTags", () => {
  assert.equal(stripLogTags("Overnight: 3 flags  [log a.jsonl] done"), "Overnight: 3 flags done");
  assert.equal(stripLogTags("x [log unterminated"), "x [log unterminated");
  fast(() => stripLogTags(" ".repeat(200000) + "[log "));
  fast(() => stripLogTags("[log ".repeat(20000)));
});

test("parseFileLineCol", () => {
  assert.deepEqual(parseFileLineCol("a/b.go:12:3: unused x"), { file: "a/b.go", line: "12", message: "unused x" });
  assert.equal(parseFileLineCol("no match here"), null);
  fast(() => parseFileLineCol(":".repeat(100000)));
  fast(() => parseFileLineCol("1:".repeat(50000) + "x"));
});
