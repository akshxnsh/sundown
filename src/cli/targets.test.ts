import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTargets, defaultDeps, exitCodeFor, formatChecks } from "./targets.ts";
import type { CheckDeps } from "./targets.ts";
import { parseTargets } from "../targets/config.ts";

const YAML = (extra = "", adapter = "go", container = "img:1") => `
t1:
  repo: o/r
  adapter: ${adapter}
  localDir: clone
  container: ${container}
  flagDiscovery:
    globs:
      - "flags/*.go"
    onByDefault: x
    ageSource: y
  regenerate:
    - gen
    - all
  generatedPaths:
    - "a/b.gen.go"
${extra}`;

function deps(yaml: string, o: Partial<CheckDeps> = {}): CheckDeps {
  return {
    targets: parseTargets(yaml),
    baseDir: "/base",
    isDir: () => true,
    globMatches: () => true,
    binResolves: () => true,
    ...o,
  };
}

test("all good is ok and exit 0", () => {
  const r = checkTargets(deps(YAML()));
  assert.equal(r[0]!.status, "ok");
  assert.equal(exitCodeFor(r), 0);
  assert.deepEqual(formatChecks(r), ["ok t1"]);
});

test("missing clone is a warning only", () => {
  const r = checkTargets(deps(YAML(), { isDir: () => false, globMatches: () => false }));
  assert.equal(r[0]!.status, "WARN");
  assert.match(r[0]!.messages[0]!.text, /missing clone/);
  assert.equal(exitCodeFor(r), 0);
});

test("glob without match fails when clone exists", () => {
  const r = checkTargets(deps(YAML(), { globMatches: () => false }));
  assert.equal(r[0]!.status, "FAIL");
  assert.equal(exitCodeFor(r), 1);
});

test("unresolved binary: warn in a container, fail without one", () => {
  const miss = { binResolves: () => false };
  assert.equal(checkTargets(deps(YAML(), miss))[0]!.status, "WARN");
  const bare = checkTargets(deps(YAML("", "go", "").replace("  container: \n", ""), miss));
  assert.equal(bare[0]!.status, "FAIL");
  assert.ok(bare[0]!.messages.some((m) => /regenerate binary/.test(m.text)));
});

test("explicit build binary is checked", () => {
  const seen: string[] = [];
  checkTargets(deps(YAML("  build:\n    - mybuild\n    - x\n"), { binResolves: (n) => (seen.push(n), true) }));
  assert.deepEqual(seen, ["mybuild", "gen"]);
});

test("generatedPaths must be relative without ..", () => {
  for (const bad of ["../x.go", "/abs/x.go", "a/../../x", "C:/x", "a\\..\\x"]) {
    const y = YAML().replace('"a/b.gen.go"', JSON.stringify(bad).replace(/\\\\/g, "\\\\"));
    const r = checkTargets(deps(y));
    assert.equal(r[0]!.status, "FAIL", bad);
  }
});

test("unknown adapter fails (targets built without parse validation)", () => {
  const d = deps(YAML());
  d.targets.t1!.adapter = "cobol";
  const r = checkTargets(d);
  assert.equal(r[0]!.status, "FAIL");
  assert.match(r[0]!.messages[0]!.text, /unknown adapter/);
});

test("defaultDeps against a real temp dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "targets-check-"));
  try {
    mkdirSync(join(dir, "clone", "flags"), { recursive: true });
    writeFileSync(join(dir, "clone", "flags", "a.go"), "package flags\n");
    const d = defaultDeps(parseTargets(YAML()), dir);
    d.binResolves = () => true;
    assert.equal(checkTargets(d)[0]!.status, "ok");
    rmSync(join(dir, "clone", "flags", "a.go"));
    assert.equal(checkTargets(d)[0]!.status, "FAIL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
