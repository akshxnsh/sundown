import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { resolveInside, safeBranch, safeFlagName, safePackagePath, safeRef, safeSessionId } from "./validate.ts";

test("safeFlagName accepts identifiers and rejects others", () => {
  assert.equal(safeFlagName("ref_iterator"), "ref_iterator");
  assert.equal(safeFlagName("FeatX1"), "FeatX1");
  for (const bad of ["", "a-b", "a b", "a/b", "--x", "a;b", "a".repeat(81)]) assert.throws(() => safeFlagName(bad));
  assert.equal(safeFlagName("a".repeat(80)).length, 80);
});

test("safeSessionId enforces charset and length", () => {
  assert.equal(safeSessionId("sess_new"), "sess_new");
  for (const bad of ["short", "a".repeat(129), "bad id\n; rm", "../../etc/passwd", ""]) assert.throws(() => safeSessionId(bad));
});

test("safeBranch requires sundown/ prefix and safe rest", () => {
  assert.equal(safeBranch("sundown/ref_iterator"), "sundown/ref_iterator");
  for (const bad of ["main", "sundown/", "sundown/a b", "sundown/a;b", "sundown/a..b", "--upload-pack=x", "xsundown/a"]) {
    assert.throws(() => safeBranch(bad));
  }
});

test("safeRef rejects option-like and malformed refs", () => {
  assert.equal(safeRef("main"), "main");
  assert.equal(safeRef("sundown/x"), "sundown/x");
  for (const bad of ["-x", "--output=f", "a..b", "a b", "a;b", ""]) assert.throws(() => safeRef(bad));
});

test("safePackagePath matches ./dir style paths only", () => {
  for (const ok of [".", "./a", "./internal/foo-bar/v2.x"]) assert.equal(safePackagePath(ok), ok);
  for (const bad of ["a", "/abs", "./a b", "./a;b", "-v", "./a/", "./$x"]) assert.throws(() => safePackagePath(bad));
});

test("resolveInside allows children and rejects escapes", () => {
  const base = resolve("some", "base");
  assert.equal(resolveInside(base, "a/b.json"), join(base, "a", "b.json"));
  assert.equal(resolveInside(base, base), base);
  assert.throws(() => resolveInside(base, "../x"));
  assert.throws(() => resolveInside(base, "a/../../x"));
  assert.throws(() => resolveInside(base, resolve("other", "x")));
});
