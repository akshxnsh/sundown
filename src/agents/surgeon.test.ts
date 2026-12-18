import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSurgeon } from "./surgeon.ts";
import type { TirionOpts, TirionResult } from "../tools/tirion.ts";

const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "surgeon-"));
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
  mkdirSync(join(dir, "internal"), { recursive: true });
  writeFileSync(join(dir, "internal", "flag.go"), "package internal\n\nvar RefIterator = true\nvar old = 1\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init");
  return dir;
}

const log = { write: () => undefined };

interface Fake {
  calls: TirionOpts[];
  run: (o: TirionOpts) => Promise<TirionResult>;
}

function fakeTirion(edit: ((cwd: string) => void) | null = (cwd) =>
  writeFileSync(join(cwd, "internal", "flag.go"), "package internal\n")): Fake {
  const calls: TirionOpts[] = [];
  return {
    calls,
    run: async (o) => {
      calls.push(o);
      const sid = o.resumeSessionId ?? "sess_new";
      o.onSessionId?.(sid);
      edit?.(o.cwd);
      return { sessionId: sid, exitCode: 0, finalText: "done", attempts: 1, outcomeStatus: "completed", ok: true };
    },
  };
}

const base = (repoDir: string, f: Fake) => ({
  repoDir,
  baseBranch: "main",
  flag: "ref_iterator",
  flagFile: "internal/flag.go",
  evidence: ["flag.go:3"],
  log,
  runTirion: f.run,
});

test("creates branch, commits, and reports stats", async () => {
  const dir = makeRepo();
  const r = await runSurgeon(base(dir, fakeTirion()));
  assert.equal(r.branch, "sundown/ref_iterator");
  assert.equal(r.tirionSessionId, "sess_new");
  assert.deepEqual(r.filesChanged, ["internal/flag.go"]);
  assert.equal(r.linesRemoved, 3);
  assert.equal(r.linesAdded, 0);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "sundown/ref_iterator");
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "1");
  assert.match(git(dir, "log", "-1", "--format=%B"), /Remove stale feature flag ref_iterator[\s\S]*sess_new/);
  assert.equal(git(dir, "log", "-1", "--format=%an"), "Sundown");
});

test("rerun reuses the same branch", async () => {
  const dir = makeRepo();
  await runSurgeon(base(dir, fakeTirion()));
  const f = fakeTirion((cwd) => writeFileSync(join(cwd, "internal", "extra.go"), "package internal\n"));
  const r = await runSurgeon({ ...base(dir, f), retryReason: "fix X" });
  assert.equal(r.branch, "sundown/ref_iterator");
  assert.equal(git(dir, "branch", "--list", "sundown/*").split("\n").length, 1);
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "2");
  assert.equal(f.calls[0]!.resumeSessionId, undefined); // branch already has a commit: fresh session
});

test("resumes saved session when file exists and no commit yet", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.session.json");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "sess_saved" }));
  const f = fakeTirion();
  const r = await runSurgeon(base(dir, f));
  assert.equal(f.calls[0]!.resumeSessionId, "sess_saved");
  assert.equal(r.tirionSessionId, "sess_saved");
  assert.ok(existsSync(sessionFile));
});

test("invalid session id in the session file is ignored", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.session.json");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "bad id\n; rm -rf /" }));
  const f = fakeTirion((cwd) => writeFileSync(join(cwd, "internal", "flag.go"), "package internal\n"));
  const r = await runSurgeon(base(dir, f));
  assert.equal(f.calls[0]!.resumeSessionId, undefined);
  assert.equal(r.tirionSessionId, "sess_new");
});

test("session id is saved to the session file via onSessionId", async () => {
  const dir = makeRepo();
  await runSurgeon(base(dir, fakeTirion()));
  const saved = JSON.parse(readFileSync(join(dir, ".git", "sundown", "ref_iterator.session.json"), "utf8"));
  assert.equal(saved.sessionId, "sess_new");
});

test("no changes throws", async () => {
  const dir = makeRepo();
  await assert.rejects(runSurgeon(base(dir, fakeTirion(null))), /Surgeon made no changes/);
});

test("prompt has flag, keep-on-path, no-tests and retry reason", async () => {
  const dir = makeRepo();
  const f = fakeTirion();
  await runSurgeon({ ...base(dir, f), retryReason: "Sonar S1481 unused var", lessons: ["helpers orphan"] });
  const p = f.calls[0]!.prompt;
  assert.match(p, /`ref_iterator`/);
  assert.match(p, /internal\/flag\.go/);
  assert.match(p, /KEEP the code path that runs when the flag is on/);
  assert.match(p, /Do NOT edit any `_test\.go` file or testdata/);
  assert.match(p, /fix exactly this: Sonar S1481 unused var/);
  assert.match(p, /helpers orphan/);
  assert.equal(f.calls[0]!.cwd, dir);
});

test("prompt omits retry text when no retryReason", async () => {
  const dir = makeRepo();
  const f = fakeTirion();
  await runSurgeon(base(dir, f));
  assert.doesNotMatch(f.calls[0]!.prompt, /sent this back/);
});
