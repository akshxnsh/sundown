import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_BIN } from "../tools/bins.ts";
import { courtStateStore, deriveSurgeonCommit, fakeEnv, main, resetToSurgeonCommit, startRun } from "./run.ts";
import { existsSync, copyFileSync } from "node:fs";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT_BIN, ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", windowsHide: true });
}

test("resetToSurgeonCommit drops later commits and refuses on wrong branch or non-ancestor", () => {
  const repo = mkdtempSync(join(tmpdir(), "sundown-reset-"));
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "checkout", "-q", "-b", "sundown/f1");
  writeFileSync(join(repo, "a.txt"), "2\n");
  git(repo, "commit", "-q", "-am", "surgeon");
  const surgeon = git(repo, "rev-parse", "HEAD").trim();
  writeFileSync(join(repo, "a_test.txt"), "t\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "medic");
  writeFileSync(join(repo, "keep.txt"), "untracked\n");
  assert.throws(() => resetToSurgeonCommit(repo, "other", surgeon), /refusing/);
  const medic = git(repo, "rev-parse", "HEAD").trim();
  assert.throws(() => resetToSurgeonCommit(repo, "f1", "0".repeat(40)), /refusing/);
  assert.equal(git(repo, "rev-parse", "HEAD").trim(), medic);
  resetToSurgeonCommit(repo, "f1", surgeon);
  assert.equal(git(repo, "rev-parse", "HEAD").trim(), surgeon);
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "untracked\n");
});

test("deriveSurgeonCommit skips Test Medic commits and the state store round-trips", () => {
  const repo = mkdtempSync(join(tmpdir(), "sundown-court-state-"));
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "checkout", "-q", "-b", "sundown/f1");
  writeFileSync(join(repo, "a.txt"), "2\n");
  git(repo, "commit", "-q", "-am", "Remove flag f1");
  const surgeon = git(repo, "rev-parse", "HEAD").trim();
  assert.equal(deriveSurgeonCommit(repo, "main", "sundown/f1"), surgeon);
  writeFileSync(join(repo, "a_test.txt"), "t\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Update tests for removed flag f1");
  assert.equal(deriveSurgeonCommit(repo, "main", "sundown/f1"), surgeon);

  const store = courtStateStore(repo, "f1", "sundown/f1");
  assert.equal(store.load(), undefined);
  store.save({ attempt: 2, retryReason: "why", medicRan: true, surgeonCommit: surgeon });
  assert.deepEqual(store.load(), { attempt: 2, retryReason: "why", medicRan: true, surgeonCommit: surgeon });
  store.save({ attempt: 2, medicRan: true, surgeonCommit: "0".repeat(40) });
  assert.equal(store.load(), undefined, "non-ancestor commit is ignored");
  store.clear();
  assert.equal(store.load(), undefined);
});

test("fakeEnv runs the real Surgeon over a fixture repo with the fake Tirion", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-fake-run-"));
  const repo = join(root, "repo");
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "flags.txt"), "fake_flag=on\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const effects = join(root, "effects.jsonl");
  process.env.FAKE_EDIT_FILE = "flags.txt";
  try {
    const counts = await startRun(fakeEnv({ runsRoot: join(root, "runs"), repoDir: repo, effectsFile: effects }), { targetName: "fake", runId: "fake-run-1" });
    assert.equal(counts.queued, 1);
    assert.equal(counts.ready, 1);
    assert.equal(counts.failed, 0);
    assert.equal(counts.tirion_calls, 1);
  } finally {
    delete process.env.FAKE_EDIT_FILE;
  }
  assert.equal(git(repo, "rev-list", "--count", "main..sundown/fake_flag").trim(), "1");
  const steps = readFileSync(effects, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { step: string }).step);
  assert.deepEqual(steps, ["scout", "surgeon", "court", "report"]);
});

test("start exits 2 on a failed preflight and creates no run directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-preflight-"));
  const cwd = process.cwd();
  const envRoot = process.env.SUNDOWN_WORKSPACE_ROOT;
  const targetsFile = join(root, "sundown.targets.yml");
  copyFileSync(join(cwd, "sundown.targets.yml"), targetsFile);
  const logs: string[] = [];
  const origLog = console.log;
  process.env.SUNDOWN_WORKSPACE_ROOT = root;
  process.chdir(root);
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try {
    const code = await main(["start", "--target", "grafana-go", "--run-id", "pf-1"], {
      preflight: async () => [{ name: "docker", ok: false, detail: "docker is not running" }, { name: "sonar", ok: true, detail: "" }],
    });
    assert.equal(code, 2);
  } finally {
    console.log = origLog;
    process.chdir(cwd);
    if (envRoot === undefined) delete process.env.SUNDOWN_WORKSPACE_ROOT; else process.env.SUNDOWN_WORKSPACE_ROOT = envRoot;
  }
  assert.deepEqual(JSON.parse(logs.join("\n")), { ok: false, error: "preflight failed: docker: docker is not running" });
  assert.equal(existsSync(join(root, "runs", "crew", "pf-1")), false);
});

test("start survives an ensureLabels failure (warning only)", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-labels-"));
  const cwd = process.cwd();
  const envRoot = process.env.SUNDOWN_WORKSPACE_ROOT;
  copyFileSync(join(cwd, "sundown.targets.yml"), join(root, "sundown.targets.yml"));
  const errs: string[] = [];
  const origErr = console.error;
  let called = 0;
  process.env.SUNDOWN_WORKSPACE_ROOT = root;
  process.chdir(root);
  console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
  try {
    // An invalid run id makes startRun throw right after the labels step; that error must not be the labels failure.
    await assert.rejects(
      main(["start", "--target", "grafana-go", "--run-id", "../bad"], {
        preflight: async () => [{ name: "docker", ok: true, detail: "" }],
        ensureLabels: async () => { called++; throw new Error("labels boom"); },
      }),
      (e: Error) => !/labels boom/.test(e.message),
    );
  } finally {
    console.error = origErr;
    process.chdir(cwd);
    if (envRoot === undefined) delete process.env.SUNDOWN_WORKSPACE_ROOT; else process.env.SUNDOWN_WORKSPACE_ROOT = envRoot;
  }
  assert.equal(called, 1);
  assert.ok(errs.some((l) => /labels_warning: labels boom/.test(l)));
});
