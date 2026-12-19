import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckMemo } from "./checkMemo.ts";
import { runChecks123 } from "./court.ts";
import type { Check, Runner } from "./court.ts";
import { defaultGitRun } from "../tools/git.ts";
import type { GitRun } from "../tools/git.ts";
import { goAdapter } from "../targets/go.ts";
import { typescriptAdapter } from "../targets/typescript.ts";

const ok = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });
const bad = (name: Check["name"]): Check => ({ name, passed: false, detail: "bad" });

/** Fake git: tree sha and dirtiness are variables the test moves. */
function fakeGit() {
  const st = { tree: "a".repeat(40), dirty: false, fail: false };
  const run: GitRun = async (args) => {
    if (st.fail) return { code: 128, out: "fatal" };
    if (args[0] === "status") return { code: 0, out: st.dirty ? " M x\n" : "" };
    return { code: 0, out: st.tree + "\n" };
  };
  return { st, run };
}

function setup() {
  const g = fakeGit();
  const events: any[] = [];
  const memo = createCheckMemo({ git: g.run, log: { write: (e) => { events.push(e); } }, flag: "f" });
  return { g, events, memo };
}

test("a pass is reused for the same tree, check and command, with a check_reused event", async () => {
  const s = setup();
  let n = 0;
  const fn = async () => { n++; return ok("build"); };
  await s.memo.run("build", ["go", "build"], fn);
  const again = await s.memo.run("build", ["go", "build"], fn);
  assert.equal(n, 1);
  assert.equal(again.passed, true);
  assert.deepEqual(s.events.map((e) => [e.event, e.data]), [["check_reused", { check: "build", treeSha: "a".repeat(40) }]]);
  await s.memo.run("build", ["go", "vet"], fn);
  assert.equal(n, 2, "a different command never matches");
});

test("failed, skipped and infra results are never reused", async () => {
  const s = setup();
  for (const result of [bad("build"), { ...bad("build"), skipped: true }, { ...bad("build"), infra: true }]) {
    let n = 0;
    const memo = createCheckMemo({ git: s.g.run, log: { write: () => {} } });
    await memo.run("build", [], async () => { n++; return result; });
    await memo.run("build", [], async () => { n++; return result; });
    assert.equal(n, 2);
  }
});

test("a different tree sha is never reused", async () => {
  const s = setup();
  let n = 0;
  const fn = async () => { n++; return ok("behaviour"); };
  await s.memo.run("behaviour", {}, fn);
  s.g.st.tree = "b".repeat(40);
  await s.memo.run("behaviour", {}, fn);
  assert.equal(n, 2);
  s.g.st.tree = "a".repeat(40);
  await s.memo.run("behaviour", {}, fn);
  assert.equal(n, 3, "the old tree's pass was cleared");
});

test("dirty tree or unreadable sha: nothing is memoised", async () => {
  const s = setup();
  let n = 0;
  const fn = async () => { n++; return ok("leftovers"); };
  s.g.st.dirty = true;
  await s.memo.run("leftovers", {}, fn);
  await s.memo.run("leftovers", {}, fn);
  assert.equal(n, 2);
  s.g.st.dirty = false;
  s.g.st.fail = true;
  await s.memo.run("leftovers", {}, fn);
  await s.memo.run("leftovers", {}, fn);
  assert.equal(n, 4);
});

// Real temp repo: a Test Medic commit changes only a test file; the build runner is called per adapter rule.
function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}
function repoWithMedicCommit(srcFile: string): string {
  const dir = mkdtempSync(join(tmpdir(), "memo-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feat");
  put(dir, srcFile, "// src\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "surgeon");
  return dir;
}

async function medicScenario(adapter: typeof goAdapter, srcFile: string, testFile: string) {
  const dir = repoWithMedicCommit(srcFile);
  const calls: string[] = [];
  const runner: Runner = async (cmd) => { calls.push(cmd.join(" ")); return { exitCode: 0, output: "ok" }; };
  const events: any[] = [];
  const memo = createCheckMemo({ git: defaultGitRun(dir), log: { write: (e) => { events.push(e); } } });
  const base = { repoDir: dir, baseRef: "main", branch: "feat", baselineTests: [], adapter, runner, independent: true, memo };
  const first = await runChecks123({ ...base, role: "surgeon" });
  assert.ok(first.every((c) => c.passed));
  const buildCalls = () => calls.filter((c) => c === adapter.buildCommand().join(" ")).length;
  assert.equal(buildCalls(), 1);
  // Same tree again: build is reused.
  await runChecks123({ ...base, role: "testMedic" });
  assert.equal(buildCalls(), 1);
  // Test Medic commit: new tree.
  put(dir, testFile, "// fixed test\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Update tests for removed flag f");
  await runChecks123({ ...base, role: "testMedic" });
  return { buildCalls: buildCalls(), events };
}

test("Test Medic commit on Go skips the build runner (go build ignores tests)", async () => {
  const r = await medicScenario(goAdapter, "a.go", "a_test.go");
  assert.equal(r.buildCalls, 1);
  assert.ok(r.events.some((e) => e.event === "check_reused" && e.data.check === "build"));
});

test("Test Medic commit on TypeScript runs the build runner (tsc includes tests)", async () => {
  const r = await medicScenario(typescriptAdapter as typeof goAdapter, "a.ts", "a.test.ts");
  assert.equal(r.buildCalls, 2);
});

test("Test Medic commit that touches a non-test file re-runs the build, even on Go", async () => {
  const r = await medicScenario(goAdapter, "a.go", "b.go");
  assert.equal(r.buildCalls, 2);
});

test("Test Medic commit with an unreadable diff re-runs the build", async () => {
  const dir = repoWithMedicCommit("a.go");
  let builds = 0;
  const runner: Runner = async (cmd) => { if (cmd.join(" ") === goAdapter.buildCommand().join(" ")) builds++; return { exitCode: 0, output: "ok" }; };
  const real = defaultGitRun(dir);
  const memo = createCheckMemo({ git: real, log: { write: () => {} } });
  const failingDiff: GitRun = async (args) => (args[0] === "diff" ? { code: 128, out: "fatal" } : real(args));
  const base = { repoDir: dir, baseRef: "main", branch: "feat", baselineTests: [], adapter: goAdapter, runner, independent: true, memo, git: failingDiff };
  await runChecks123({ ...base, role: "testMedic" });
  put(dir, "a_test.go", "// t\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Update tests");
  await runChecks123({ ...base, role: "testMedic" });
  assert.equal(builds, 2);
});

test("a Surgeon commit between rounds forces build to re-run, even on Go", async () => {
  const dir = repoWithMedicCommit("a.go");
  let builds = 0;
  const runner: Runner = async (cmd) => { if (cmd.join(" ") === goAdapter.buildCommand().join(" ")) builds++; return { exitCode: 0, output: "ok" }; };
  const memo = createCheckMemo({ git: defaultGitRun(dir), log: { write: () => {} } });
  const base = { repoDir: dir, baseRef: "main", branch: "feat", baselineTests: [], adapter: goAdapter, runner, independent: true, memo };
  await runChecks123({ ...base, role: "surgeon" });
  put(dir, "b.go", "package b\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "surgeon again");
  await runChecks123({ ...base, role: "surgeon" });
  assert.equal(builds, 2);
});
