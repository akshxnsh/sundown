import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBehaviour, checkBoundaries, checkBranchBoundaries, checkBuild, runChecks123, type Runner } from "./court.ts";
import type { TargetAdapter } from "../targets/adapter.ts";

// A made-up language: tests end in ".spec", generated files in ".gen", commands are echo-style.
const fake: TargetAdapter = {
  name: "fake",
  testFileHint: "files ending .spec",
  isTestFile: (p) => p.endsWith(".spec"),
  isGeneratedFile: (p) => p.endsWith(".gen"),
  isBuildArtifact: () => false,
  buildCommand: () => ["echo", "build-it"],
  testCommand: ({ units, names }) => ["echo", "run", ...units, ...(names ? ["only", ...names] : [])],
  parseTestResults: (o) => [...o.matchAll(/^PASSED (\S+)/gm)].map((m) => m[1]!),
  parseTestFailures: (o) => [...o.matchAll(/^BROKEN (\S+)/gm)].map((m) => m[1]!),
  noTestsRan: (o) => o.includes("zero tests"),
  validateUnit: (u) => {
    if (!/^[\w./-]+$/.test(u)) throw new Error("bad unit");
    return u;
  },
  unitsFor: (files) => [...new Set(files.filter((f) => f.endsWith(".src")).map((f) => f.replace(/\.src$/, "")))],
  forceFlagOnTests: (f) => `force ${f} somehow`,
  deadCodeCommand: () => null,
  regenerateCommand: () => null,
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

const dir = mkdtempSync(join(tmpdir(), "court-fake-"));
git(dir, "init", "-q", "-b", "main");
put(dir, "m/a.src", "1");
put(dir, "m/a.spec", "1");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "init");
const mk = (name: string, edit: () => void) => {
  git(dir, "checkout", "-q", "-b", name, "main");
  edit();
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", name);
};
mk("src", () => put(dir, "m/a.src", "2"));
mk("spec", () => put(dir, "m/a.spec", "2"));
mk("gen", () => put(dir, "m/x.gen", "2"));
mk("go-like", () => put(dir, "m/b_test.go", "2"));
git(dir, "checkout", "-q", "main");
const base = { repoDir: dir, baseRef: "main", adapter: fake };

test("boundaries follow the adapter, not Go naming", async () => {
  assert.equal((await checkBoundaries({ ...base, branch: "src", role: "surgeon" })).passed, true);
  const s = await checkBoundaries({ ...base, branch: "spec", role: "surgeon" });
  assert.equal(s.passed, false);
  assert.match(s.detail, /a\.spec/);
  assert.equal((await checkBoundaries({ ...base, branch: "gen", role: "surgeon" })).passed, false);
  assert.equal((await checkBoundaries({ ...base, branch: "go-like", role: "surgeon" })).passed, true);
  assert.equal((await checkBoundaries({ ...base, branch: "spec", role: "testMedic" })).passed, true);
  assert.equal((await checkBoundaries({ ...base, branch: "go-like", role: "testMedic" })).passed, false);
});

// Generated files with a regenerate command: only a "Regenerate" commit may touch them.
const regenAdapter: TargetAdapter = { ...fake, regenerateCommand: () => ["make", "gen"] };
git(dir, "checkout", "-q", "-b", "regen-ok", "main");
put(dir, "m/a.src", "3");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "Remove flag");
put(dir, "m/x.gen", "3");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "Regenerate");
git(dir, "checkout", "-q", "-b", "regen-hand", "main");
put(dir, "m/a.src", "4");
put(dir, "m/x.gen", "4");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "Remove flag");
git(dir, "checkout", "-q", "-b", "regen-mixed", "regen-ok");
put(dir, "m/x.gen", "5");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "tweak generated file");
git(dir, "checkout", "-q", "-b", "cfg-gen", "main");
put(dir, "m/data.json", "1");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "Remove flag");
git(dir, "checkout", "-q", "main");

test("generated files need a Regenerate commit and may not be hand-edited", async () => {
  const b = { ...base, adapter: regenAdapter, role: "surgeon" as const };
  const ok = await checkBoundaries({ ...b, branch: "regen-ok" });
  assert.equal(ok.passed, true, ok.detail);
  const hand = await checkBoundaries({ ...b, branch: "regen-hand" });
  assert.equal(hand.passed, false);
  assert.match(hand.detail, /hand-edited generated files.*m\/x\.gen/);
  const mixed = await checkBoundaries({ ...b, branch: "regen-mixed" });
  assert.equal(mixed.passed, false);
  assert.match(mixed.detail, /m\/x\.gen/);
  // Without a regenerate command, any generated file in the diff is a breach.
  const none = await checkBoundaries({ ...base, branch: "regen-ok", role: "surgeon" });
  assert.equal(none.passed, false);
  assert.match(none.detail, /hand-edited generated files/);
});

test("config generatedPaths count as generated files", async () => {
  const b = { ...base, adapter: regenAdapter, role: "surgeon" as const, branch: "cfg-gen" };
  assert.equal((await checkBoundaries(b)).passed, true);
  const r = await checkBoundaries({ ...b, generatedPaths: ["m/*.json"] });
  assert.equal(r.passed, false);
  assert.match(r.detail, /m\/data\.json/);
  const viaAdapter = await checkBoundaries({ ...b, adapter: { ...regenAdapter, generatedPaths: ["m/*.json"] } });
  assert.equal(viaAdapter.passed, false);
});

test("build and behaviour run the adapter's echo-style commands", async () => {
  const seen: string[][] = [];
  const runner: Runner = async (cmd) => {
    seen.push(cmd);
    return { exitCode: 0, output: cmd.includes("only") ? "PASSED t1\nPASSED t2\n" : "" };
  };
  const b = await checkBuild({ repoDir: dir, adapter: fake, runner });
  assert.equal(b.passed, true);
  const c = await checkBehaviour({ repoDir: dir, adapter: fake, runner, baselineTests: ["u/one:t1", "u/one:t2"], units: ["u/two"] });
  assert.equal(c.passed, true, c.detail);
  assert.deepEqual(seen, [
    ["echo", "build-it"],
    ["echo", "run", "u/one", "only", "t1", "t2"],
    ["echo", "run", "u/two"],
  ]);
});

test("behaviour uses adapter parsing and unit validation", async () => {
  const fail: Runner = async () => ({ exitCode: 1, output: "BROKEN t9\n" });
  const f = await checkBehaviour({ repoDir: dir, adapter: fake, runner: fail, baselineTests: [], units: ["u"] });
  assert.equal(f.passed, false);
  assert.match(f.detail, /t9/);
  const none: Runner = async () => ({ exitCode: 0, output: "zero tests\n" });
  const n = await checkBehaviour({ repoDir: dir, adapter: fake, runner: none, baselineTests: ["u:t1"], units: [] });
  assert.match(n.detail, /no tests to run/);
  const bad = await checkBehaviour({ repoDir: dir, adapter: fake, runner: none, baselineTests: [], units: ["a b"] });
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /invalid test units/);
});

test("runChecks123 with the fake adapter and real echo commands", async () => {
  // `node -p` stands in for echo, which is not an executable on every platform.
  const real = { ...fake, buildCommand: () => [process.execPath, "-p", "'build-it'"], testCommand: () => [process.execPath, "-p", "'tests'"] };
  const checks = await runChecks123({ ...base, adapter: real, branch: "src", role: "surgeon", baselineTests: [] });
  assert.deepEqual(checks.map((c) => [c.name, c.passed]), [["boundaries", true], ["build", true], ["behaviour", true]]);
  assert.match(checks[1]!.detail, /-p 'build-it' ok/);
});

test("checkBranchBoundaries checks surgeon and Test Medic commits per range", async () => {
  git(dir, "checkout", "-q", "-b", "medic-ok", "main");
  put(dir, "m/a.src", "6");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Remove flag f");
  const surgeonSha = git(dir, "rev-parse", "HEAD").trim();
  put(dir, "m/a.spec", "6");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Update tests for removed flag f");
  git(dir, "checkout", "-q", "-b", "surgeon-test", "main");
  put(dir, "m/a.src", "7");
  put(dir, "m/a.spec", "7");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Remove flag g");
  git(dir, "checkout", "-q", "main");

  // Whole-branch surgeon check would flag the Test Medic commit; the per-range check does not.
  assert.equal((await checkBoundaries({ ...base, branch: "medic-ok", role: "surgeon" })).passed, false);
  const ok = await checkBranchBoundaries({ ...base, branch: "medic-ok" });
  assert.equal(ok.check.passed, true, ok.check.detail);
  assert.equal(ok.surgeonRef, surgeonSha);
  assert.match(ok.check.detail, /testMedic commits/);

  const bad = await checkBranchBoundaries({ ...base, branch: "surgeon-test" });
  assert.equal(bad.check.passed, false);
  assert.match(bad.check.detail, /surgeon may not touch test files: m\/a\.spec/);
});

test("the container image from the adapter reaches the runner", async () => {
  const opts: unknown[] = [];
  const runner: Runner = async (_cmd, o) => {
    opts.push(o.container);
    return { exitCode: 0, output: "" };
  };
  await checkBuild({ repoDir: dir, adapter: { ...fake, containerImage: "img:1" }, runner });
  await checkBuild({ repoDir: dir, adapter: fake, runner });
  assert.deepEqual(opts, [{ image: "img:1" }, undefined]);
});
