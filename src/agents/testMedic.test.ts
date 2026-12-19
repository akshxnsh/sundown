import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LimitError } from "../crew/pacing.ts";
import { boundFailureOutput, buildTestMedicPrompt, runTestMedic } from "./testMedic.ts";
import type { TirionOpts, TirionResult } from "../tools/tirion.ts";

const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();

function makeRepo(withBranch = true): string {
  const dir = mkdtempSync(join(tmpdir(), "medic-"));
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
  mkdirSync(join(dir, "internal"), { recursive: true });
  writeFileSync(join(dir, "internal", "a.go"), "package internal\n");
  writeFileSync(join(dir, "internal", "a_test.go"), "package internal\n\nvar x = FlagOn\nvar y = 2\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init");
  if (withBranch) git(dir, "switch", "-c", "sundown/ref_iterator");
  return dir;
}

const log = { write: (_e: any) => undefined as unknown };

function fakeTirion(edit: ((cwd: string) => void) | null) {
  const calls: TirionOpts[] = [];
  return {
    calls,
    run: async (o: TirionOpts): Promise<TirionResult> => {
      calls.push(o);
      const sid = o.resumeSessionId ?? "sess_new";
      o.onSessionId?.(sid);
      edit?.(o.cwd);
      return { sessionId: sid, exitCode: 0, finalText: "done", attempts: 1, outcomeStatus: "completed", limited: false, stderrTail: "", ok: true };
    },
  };
}

const fixTest = (cwd: string) => writeFileSync(join(cwd, "internal", "a_test.go"), "package internal\n\nvar y = 2\n");

const opts = (repoDir: string, f: ReturnType<typeof fakeTirion>, l = log) => ({
  repoDir,
  flag: "ref_iterator",
  failureOutput: "undefined: FlagOn",
  log: l,
  runTirion: f.run,
});

test("commits test changes as Sundown and reports stats", async () => {
  const dir = makeRepo();
  const f = fakeTirion(fixTest);
  const r = await runTestMedic(opts(dir, f));
  assert.equal(r.branch, "sundown/ref_iterator");
  assert.deepEqual(r.filesChanged, ["internal/a_test.go"]);
  assert.equal(r.linesRemoved, 1);
  assert.equal(r.linesAdded, 0);
  assert.equal(r.tirionSessionId, "sess_new");
  assert.equal(r.tirionOk, true);
  assert.equal(r.noChanges, false);
  assert.equal(git(dir, "log", "-1", "--format=%s"), "Update tests for removed flag ref_iterator");
  assert.equal(git(dir, "log", "-1", "--format=%an"), "Sundown");
  assert.match(f.calls[0]!.prompt, /undefined: FlagOn/);
  assert.match(f.calls[0]!.prompt, /Edit ONLY test files/);
});

test("a limited Tirion run throws LimitError and commits nothing", async () => {
  const dir = makeRepo();
  const f = fakeTirion(fixTest);
  const limited = async (o: TirionOpts): Promise<TirionResult> => ({ ...(await f.run(o)), ok: false, limited: true });
  await assert.rejects(runTestMedic({ ...opts(dir, f), runTirion: limited }), LimitError);
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "0");
});

test("no changes returns noChanges without committing", async () => {
  const dir = makeRepo();
  const r = await runTestMedic(opts(dir, fakeTirion(null)));
  assert.equal(r.noChanges, true);
  assert.deepEqual(r.filesChanged, []);
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "0");
});

test("throws when the branch is missing", async () => {
  const dir = makeRepo(false);
  await assert.rejects(runTestMedic(opts(dir, fakeTirion(fixTest))), /existing branch sundown\/ref_iterator/);
});

test("reverts non-test changes and logs boundary_breach", async () => {
  const dir = makeRepo();
  const events: any[] = [];
  const f = fakeTirion((cwd) => {
    fixTest(cwd);
    writeFileSync(join(cwd, "internal", "a.go"), "package internal\n\nvar bad = 1\n");
    writeFileSync(join(cwd, "internal", "new.go"), "package internal\n");
    mkdirSync(join(cwd, "internal", "testdata"), { recursive: true });
    writeFileSync(join(cwd, "internal", "testdata", "d.txt"), "data\n");
  });
  const r = await runTestMedic(opts(dir, f, { write: (e) => events.push(e) }));
  assert.equal(readFileSync(join(dir, "internal", "a.go"), "utf8").replace(/\r\n/g, "\n"), "package internal\n");
  assert.equal(existsSync(join(dir, "internal", "new.go")), false);
  assert.deepEqual(r.filesChanged.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["internal/a_test.go", "internal/testdata/d.txt"]);
  const breach = events.find((e) => e.event === "boundary_breach");
  assert.ok(breach);
  assert.deepEqual(breach.data.files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["internal/a.go", "internal/new.go"]);
  assert.equal(git(dir, "status", "--porcelain"), "");
});

test("only non-test changes: reverted, noChanges true", async () => {
  const dir = makeRepo();
  const f = fakeTirion((cwd) => writeFileSync(join(cwd, "internal", "a.go"), "package internal\n\nvar bad = 1\n"));
  const r = await runTestMedic(opts(dir, f));
  assert.equal(r.noChanges, true);
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "0");
  assert.equal(git(dir, "status", "--porcelain"), "");
});

test("resumes a saved session and saves the id", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.testmedic.session.json");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "sess_saved" }));
  const f = fakeTirion(fixTest);
  const r = await runTestMedic(opts(dir, f));
  assert.equal(f.calls[0]!.resumeSessionId, "sess_saved");
  assert.equal(r.tirionSessionId, "sess_saved");
});

test("invalid saved session id is ignored", async () => {
  const dir = makeRepo();
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(join(dir, ".git", "sundown", "ref_iterator.testmedic.session.json"), JSON.stringify({ sessionId: "bad id\n; x" }));
  const f = fakeTirion(fixTest);
  await runTestMedic(opts(dir, f));
  assert.equal(f.calls[0]!.resumeSessionId, undefined);
});

test("failure output is bounded: ANSI stripped, last 6000 chars, flag lines kept", () => {
  const noisy = `\u001b[31mFAIL ref_iterator old line\u001b[0m\n` + "x".repeat(9000) + "\nTAIL_MARK";
  const out = boundFailureOutput(noisy, "ref_iterator");
  assert.ok(!out.includes("\u001b"));
  assert.ok(out.includes("FAIL ref_iterator old line"));
  assert.ok(out.endsWith("TAIL_MARK"));
  assert.ok(out.length < 6000 + 500);
  assert.equal(boundFailureOutput("short \u001b[1mok\u001b[0m", "f"), "short ok");
});

test("prompt asks for minimal deletion and a one-line-per-test reply; output is bounded", () => {
  const p = buildTestMedicPrompt({ flag: "ref_iterator", failureOutput: "y".repeat(20000) });
  assert.match(p, /Prefer deleting only the assertion or case/);
  assert.match(p, /one line per test/);
  assert.ok(p.length < 9000);
});

test("no changes removes the saved session; a limited run keeps it", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.testmedic.session.json");
  await runTestMedic(opts(dir, fakeTirion(null)));
  assert.equal(existsSync(sessionFile), false);
  const f = fakeTirion(null);
  const limited = async (o: TirionOpts): Promise<TirionResult> => ({ ...(await f.run(o)), ok: false, limited: true });
  await assert.rejects(runTestMedic({ ...opts(dir, f), runTirion: limited }), LimitError);
  assert.equal(existsSync(sessionFile), true);
});

test("a non-limited Tirion error keeps the session for the retry", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.testmedic.session.json");
  const f = fakeTirion(null);
  const failed = async (o: TirionOpts): Promise<TirionResult> => ({ ...(await f.run(o)), ok: false });
  await runTestMedic({ ...opts(dir, f), runTirion: failed });
  assert.equal(existsSync(sessionFile), true);
});

test("excluded build output is not committed and the commit adds explicit paths", async () => {
  const dir = makeRepo();
  const f = fakeTirion((cwd) => {
    fixTest(cwd);
    mkdirSync(join(cwd, ".tirion"), { recursive: true });
    writeFileSync(join(cwd, ".tirion", "state.json"), "{}");
    mkdirSync(join(cwd, "_build"), { recursive: true });
    writeFileSync(join(cwd, "_build", "out.txt"), "x");
  });
  const r = await runTestMedic(opts(dir, f));
  assert.deepEqual(r.filesChanged, ["internal/a_test.go"]);
});

test("result carries filesChanged, diff counts and a capped summary logged as testMedic_summary", async () => {
  const dir = makeRepo();
  const events: any[] = [];
  const f = fakeTirion(fixTest);
  const long = async (o: TirionOpts): Promise<TirionResult> => ({ ...(await f.run(o)), finalText: "TestX: removed flag-off case\n" + "z".repeat(2000) });
  const r = await runTestMedic({ ...opts(dir, f, { write: (e) => events.push(e) }), runTirion: long });
  assert.deepEqual(r.filesChanged, ["internal/a_test.go"]);
  assert.equal(r.linesRemoved, 1);
  assert.equal(r.summary.length, 800);
  const ev = events.find((e) => e.event === "testMedic_summary");
  assert.equal(ev.data.summary, r.summary);
});
