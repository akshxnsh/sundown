import { test } from "node:test";
import assert from "node:assert/strict";
import { getAdapter } from "./index.ts";
import { createTypeScriptAdapter, typescriptAdapter as ts } from "./typescript.ts";
import { matchesGlob } from "./glob.ts";

test("registered as typescript", () => {
  assert.equal(getAdapter("typescript"), ts);
});

test("isTestFile", () => {
  for (const p of ["a/b.test.ts", "a/b.test.tsx", "a/b.spec.ts", "a/b.spec.tsx", "a/__tests__/x.ts", "__mocks__/y.ts", "a/testdata/z.json", "testdata/z.json"]) {
    assert.equal(ts.isTestFile(p), true, p);
  }
  for (const p of ["a/b.ts", "a/b.tsx", "a/contest.ts", "a/test.ts"]) assert.equal(ts.isTestFile(p), false, p);
});

test("isGeneratedFile and isBuildArtifact", () => {
  for (const p of ["a/x.gen.ts", "a/x.generated.ts", "generated/x.ts", "a/generated/x.ts"]) assert.equal(ts.isGeneratedFile(p), true, p);
  for (const p of ["a/x.ts", "a/regenerated.ts"]) assert.equal(ts.isGeneratedFile(p), false, p);
  assert.equal(ts.isBuildArtifact("node_modules/x/index.js"), true);
  assert.equal(ts.isBuildArtifact("a/b.ts"), false);
});

test("commands", () => {
  assert.deepEqual(ts.buildCommand(), ["pnpm", "exec", "tsc", "--noEmit"]);
  assert.deepEqual(ts.testCommand({ units: ["a/b.ts", "a/c.test.ts"] }), [
    "pnpm", "exec", "jest", "--ci", "--verbose", "--findRelatedTests", "a/b.ts", "a/c.test.ts",
  ]);
  const named = ts.testCommand({ units: ["a/b.ts"], names: ["works", "a (b)"] });
  assert.deepEqual(named.slice(0, 7), ["pnpm", "exec", "jest", "--ci", "--verbose", "--testNamePattern", "^(works|a \\(b\\))$"]);
  assert.deepEqual(ts.deadCodeCommand(["a.ts"]), ["pnpm", "exec", "eslint", "--rule", "no-unused-vars:error", "a.ts"]);
  assert.equal(ts.regenerateCommand(), null);
  assert.deepEqual(createTypeScriptAdapter({ regenerateCommand: ["make", "gen"] }).regenerateCommand(), ["make", "gen"]);
});

test("unitsFor keeps changed ts and tsx files only", () => {
  assert.deepEqual(ts.unitsFor(["a/b.ts", "a/b.ts", "c/d.tsx", "README.md", "e.go", "f\\g.ts"]), ["a/b.ts", "c/d.tsx", "f/g.ts"]);
});

test("validateUnit rejects option-like and traversal paths", () => {
  assert.equal(ts.validateUnit("public/app/a.ts"), "public/app/a.ts");
  for (const bad of ["--config=x", "../x.ts", "a/../b.ts", "a b.ts", "a;b.ts", ""]) assert.throws(() => ts.validateUnit(bad), /invalid/, bad);
});

test("parses jest --verbose output", () => {
  const out = [
    "PASS public/app/a.test.ts",
    "  thing",
    "    ✓ does it (3 ms)",
    "    ✓ does more",
    "    ✕ breaks (12 ms)",
    "  ✓ top level",
    "",
  ].join("\r\n");
  assert.deepEqual(ts.parseTestResults(out), ["does it", "does more", "top level"]);
  assert.deepEqual(ts.parseTestFailures(out), ["breaks"]);
  assert.equal(ts.noTestsRan("No tests found, exiting with code 1"), true);
  assert.equal(ts.noTestsRan(out), false);
});

test("forceFlagOnTests mentions both toggle styles", () => {
  const h = ts.forceFlagOnTests("myFlag");
  assert.match(h, /config\.featureToggles\.myFlag = true/);
  assert.match(h, /useBooleanFlagValue\('myFlag'/);
});

test("matchesGlob", () => {
  assert.equal(matchesGlob("a/b/c.go", ["a/**/c.go"]), true);
  assert.equal(matchesGlob("a/c.go", ["a/**/c.go"]), true);
  assert.equal(matchesGlob("a/b/c.go", ["a/*.go"]), false);
  assert.equal(matchesGlob("a/x.go", ["a/*.go"]), true);
  assert.equal(matchesGlob("a/xgo", ["a/*.go"]), false);
});
