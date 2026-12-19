import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBehaviour, checkLeftovers, type Runner } from "./court.ts";
import type { TargetAdapter } from "../targets/adapter.ts";

const base: TargetAdapter = {
  name: "fake",
  testFileHint: "",
  isTestFile: () => false,
  isGeneratedFile: () => false,
  isBuildArtifact: () => false,
  buildCommand: () => ["echo"],
  testCommand: () => ["echo"],
  parseTestResults: () => [],
  parseTestFailures: () => [],
  noTestsRan: () => false,
  validateUnit: (u) => u,
  unitsFor: (files) => files,
  forceFlagOnTests: () => "",
  deadCodeCommand: (units) => ["deadtool", ...units],
  regenerateCommand: () => null,
};
const noTool: TargetAdapter = { ...base, deadCodeCommand: () => null };

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

const dir = mkdtempSync(join(tmpdir(), "court-left-"));
git(dir, "init", "-q", "-b", "main");
put(dir, "pkg/a.go", "1\n");
put(dir, "pkg/b.go", "1\n");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "init");
git(dir, "checkout", "-q", "-b", "feat");
put(dir, "pkg/a.go", "2\n");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "edit");

const o = { repoDir: dir, baseRef: "main", branch: "feat", adapter: base };
const runnerFor = (branchOut: string, baseOut: string, code = 1): Runner => async (_cmd, opts) => ({
  exitCode: code,
  output: opts.cwd === dir ? branchOut : baseOut,
});

test("orphaned helper only on the branch fails", async () => {
  const out = "pkg/a.go:10:6: func helper is unused\npkg/b.go:3:1: other unused\n";
  const c = await checkLeftovers({ ...o, runner: runnerFor(out, "") });
  assert.equal(c.name, "leftovers");
  assert.equal(c.passed, false);
  assert.notEqual(c.infra, true);
  assert.equal(c.detail, "pkg/a.go:10 func helper is unused");
});

test("40 leftovers list exactly 30 file:line entries", async () => {
  const out = Array.from({ length: 40 }, (_, i) => `pkg/a.go:${i + 1}:1: thing${i} unused`).join("\n") + "\n";
  const c = await checkLeftovers({ ...o, runner: runnerFor(out, "") });
  assert.equal(c.passed, false);
  assert.equal(c.detail.match(/pkg\/a\.go:\d+ /g)?.length, 30);
  assert.match(c.detail, /pkg\/a\.go:30 /);
  assert.doesNotMatch(c.detail, /pkg\/a\.go:31 /);
  assert.match(c.detail, /\+10 more/);
});

test("same finding on base passes even when the line moved", async () => {
  const c = await checkLeftovers({
    ...o,
    runner: runnerFor("pkg/a.go:12:6: func helper is unused\n", "pkg/a.go:3:6: func helper is unused\n"),
  });
  assert.equal(c.passed, true);
});

test("no dead-code tool passes", async () => {
  const c = await checkLeftovers({ ...o, adapter: noTool });
  assert.equal(c.passed, true);
  assert.equal(c.detail, "no dead-code tool for this adapter");
});

test("tool crash is infra", async () => {
  const c = await checkLeftovers({ ...o, runner: runnerFor("boom\n", "", 2) });
  assert.equal(c.passed, false);
  assert.equal(c.infra, true);
});

test("timeout is infra", async () => {
  const c = await checkLeftovers({ ...o, runner: async () => ({ exitCode: null, output: "", timedOut: true }) });
  assert.equal(c.passed, false);
  assert.equal(c.infra, true);
});

test("base findings are cached per base sha and unit set: the base worktree runs once per key", async () => {
  let baseRuns = 0;
  const runner: Runner = async (_c, opts) => {
    if (opts.cwd !== dir) { baseRuns++; return { exitCode: 0, output: "" }; }
    return { exitCode: 1, output: "pkg/a.go:1:1: x unused\n" };
  };
  const baseCache = new Map<string, Set<string>>();
  const first = await checkLeftovers({ ...o, runner, baseCache });
  const second = await checkLeftovers({ ...o, runner, baseCache });
  assert.deepEqual(second, first);
  assert.equal(baseRuns, 1);
  assert.equal(baseCache.size, 1);
  await checkLeftovers({ ...o, runner, baseCache, adapter: { ...base, unitsFor: () => ["other"] } });
  assert.equal(baseRuns, 2, "a different unit set is a different key");
});

test("behaviour timeout under contention is infra; without contention it stays a failure", async () => {
  const runner: Runner = async () => ({ exitCode: null, output: "", timedOut: true });
  const args = { repoDir: dir, baselineTests: [], units: ["pkg"], adapter: base, runner };
  const contended = await checkBehaviour({ ...args, contended: true });
  assert.equal(contended.passed, false);
  assert.equal(contended.infra, true);
  const alone = await checkBehaviour(args);
  assert.equal(alone.passed, false);
  assert.notEqual(alone.infra, true);
});

test("worktree is removed after the base run", async () => {
  const seen: string[] = [];
  const runner: Runner = async (_c, opts) => {
    if (opts.cwd !== dir) seen.push(opts.cwd);
    return { exitCode: 1, output: opts.cwd === dir ? "pkg/a.go:1:1: x unused\n" : "" };
  };
  const c = await checkLeftovers({ ...o, runner });
  assert.equal(c.passed, false);
  assert.equal(seen.length, 1);
  assert.equal(existsSync(seen[0]!), false);
});
