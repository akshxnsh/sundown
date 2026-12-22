import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSurgeon } from "./surgeon.ts";
import { LimitError } from "../crew/pacing.ts";
import { stepStorage } from "../crew/stepAbort.ts";
import { goAdapter } from "../targets/go.ts";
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
      return { sessionId: sid, exitCode: 0, finalText: "done", attempts: 1, outcomeStatus: "completed", limited: false, stderrTail: "", ok: true };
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

test("runs the regenerate command and commits its output as Regenerate", async () => {
  const dir = makeRepo();
  const seen: unknown[] = [];
  const adapter = { ...goAdapter, containerImage: "img:1", regenerateCommand: () => ["make", "gen"], generatedPaths: ["internal/gen.txt"] };
  const r = await runSurgeon({
    ...base(dir, fakeTirion()),
    adapter,
    runCommand: async (cmd, o) => {
      seen.push([cmd, o.container?.image]);
      writeFileSync(join(dir, "internal", "gen.txt"), "generated\n");
      return { exitCode: 0, output: "" };
    },
  });
  assert.deepEqual(seen, [[["make", "gen"], "img:1"]]);
  assert.equal(git(dir, "log", "-1", "--format=%s"), "Regenerate");
  assert.equal(git(dir, "show", "--name-only", "--format=", "HEAD"), "internal/gen.txt");
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "2");
  assert.deepEqual(r.filesChanged.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["internal/flag.go", "internal/gen.txt"]);
});

test("a step stopped during the regenerate command commits no generated files", async () => {
  const dir = makeRepo();
  const controller = new AbortController();
  const adapter = { ...goAdapter, regenerateCommand: () => ["make", "gen"], generatedPaths: ["internal/gen.txt"] };
  const run = stepStorage.run(controller.signal, () =>
    runSurgeon({
      ...base(dir, fakeTirion()),
      adapter,
      runCommand: async () => {
        writeFileSync(join(dir, "internal", "gen.txt"), "generated\n");
        controller.abort();
        return { exitCode: 0, output: "" };
      },
    }),
  );
  await assert.rejects(run, /step stopped after its time limit/);
  assert.equal(git(dir, "log", "-1", "--format=%s"), "Remove stale feature flag ref_iterator");
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "1");
  assert.match(git(dir, "status", "--porcelain"), /gen\.txt/);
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

test("a limited Tirion run throws LimitError and commits nothing", async () => {
  const dir = makeRepo();
  const f = fakeTirion();
  const limited = async (o: TirionOpts): Promise<TirionResult> => ({ ...(await f.run(o)), ok: false, limited: true, limitLine: "You've hit your limit \u00b7 resets 3pm" });
  await assert.rejects(runSurgeon({ ...base(dir, f), runTirion: limited }), (e: unknown) => e instanceof LimitError && /usage limit/.test(e.message) && e.resetAt instanceof Date);
  assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  assert.notEqual(git(dir, "status", "--porcelain"), ""); // half edit left uncommitted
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

test("stale branch with a test-medic commit is reset from base", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.session.json");
  const c = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m"];
  git(dir, "switch", "-c", "sundown/ref_iterator");
  writeFileSync(join(dir, "internal", "flag.go"), "package internal\n");
  git(dir, ...c.slice(0, 4), "commit", "-q", "-a", "-m", "Remove stale feature flag ref_iterator");
  writeFileSync(join(dir, "internal", "a_test.go"), "package internal\n");
  git(dir, "add", "-A");
  git(dir, ...c, "Update tests for removed flag ref_iterator");
  writeFileSync(join(dir, "stray.txt"), "junk");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "sess_old" }));
  const events: any[] = [];
  const f = fakeTirion();
  const r = await runSurgeon({ ...base(dir, f), log: { write: (e: any) => events.push(e) } });
  assert.equal(f.calls[0]!.resumeSessionId, undefined);
  assert.deepEqual(r.filesChanged, ["internal/flag.go"]);
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "1");
  assert.ok(!existsSync(join(dir, "stray.txt")));
  assert.ok(events.some((e) => e.event === "branch_reset" && /Surgeon/.test(e.data.reason)));
});

test("retryReason keeps the branch and its test-medic commit (no reset)", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.session.json");
  const c = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m"];
  git(dir, "switch", "-c", "sundown/ref_iterator");
  writeFileSync(join(dir, "internal", "flag.go"), "package internal\n");
  git(dir, ...c.slice(0, 4), "commit", "-q", "-a", "-m", "Remove stale feature flag ref_iterator");
  writeFileSync(join(dir, "internal", "a_test.go"), "package internal\n");
  git(dir, "add", "-A");
  git(dir, ...c, "Update tests for removed flag ref_iterator");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "sess_old" }));
  const events: any[] = [];
  const f = fakeTirion(null);
  await runSurgeon({ ...base(dir, f), retryReason: "fix behaviour", log: { write: (e: any) => events.push(e) } });
  assert.ok(!events.some((e) => e.event === "branch_reset"));
  assert.equal(git(dir, "rev-list", "--count", "main..sundown/ref_iterator"), "2");
  assert.ok(existsSync(join(dir, "internal", "a_test.go")));
  assert.match(git(dir, "log", "-1", "--format=%s"), /Update tests for removed flag/);
});

test("mid-run branch with a session file is resumed", async () => {
  const dir = makeRepo();
  const sessionFile = join(dir, ".git", "sundown", "ref_iterator.session.json");
  git(dir, "switch", "-c", "sundown/ref_iterator");
  writeFileSync(join(dir, "internal", "flag.go"), "package internal\n");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-a", "-m", "Remove stale feature flag ref_iterator");
  const sha = git(dir, "rev-parse", "HEAD");
  mkdirSync(join(dir, ".git", "sundown"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ sessionId: "sess_mid" }));
  const events: any[] = [];
  await runSurgeon({ ...base(dir, fakeTirion()), log: { write: (e: any) => events.push(e) } });
  assert.ok(!events.some((e) => e.event === "branch_reset"));
  assert.equal(git(dir, "rev-parse", "HEAD"), sha);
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

test("no changes returns a noChanges result", async () => {
  const dir = makeRepo();
  const r = await runSurgeon(base(dir, fakeTirion(null)));
  assert.equal(r.noChanges, true);
  assert.deepEqual(r.filesChanged, []);
  assert.equal(r.tirionOk, true);
});

test("build output and tool state are excluded and logged as skip", async () => {
  const dir = makeRepo();
  const events: any[] = [];
  const f = fakeTirion((cwd) => {
    writeFileSync(join(cwd, "internal", "flag.go"), "package internal\n");
    writeFileSync(join(cwd, "app.exe"), "x");
    writeFileSync(join(cwd, "pkg.test"), "x");
    writeFileSync(join(cwd, "cover.out"), "x");
    writeFileSync(join(cwd, ".tirion-state"), "x");
    mkdirSync(join(cwd, "_build"), { recursive: true });
    writeFileSync(join(cwd, "_build", "a.go"), "x");
    writeFileSync(join(cwd, "big.bin"), Buffer.alloc(1024 * 1024 + 1));
  });
  const r = await runSurgeon({ ...base(dir, f), log: { write: (e: any) => events.push(e) } });
  assert.deepEqual(r.filesChanged, ["internal/flag.go"]);
  const skipped = events.filter((e) => e.event === "skip").map((e) => e.data.path).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(skipped, [".tirion-state", "_build/a.go", "app.exe", "big.bin", "cover.out", "pkg.test"]);
});

test("tirion not ok is logged but the verified diff is still committed", async () => {
  const dir = makeRepo();
  const events: any[] = [];
  const f = fakeTirion();
  const run = f.run;
  f.run = async (o) => ({ ...(await run(o)), ok: false, exitCode: 1, outcomeStatus: "failed" });
  const r = await runSurgeon({ ...base(dir, f), log: { write: (e: any) => events.push(e) } });
  assert.equal(r.tirionOk, false);
  assert.deepEqual(r.filesChanged, ["internal/flag.go"]);
  const ev = events.find((e) => e.event === "tirion_not_ok");
  assert.deepEqual(ev.data, { outcomeStatus: "failed", exitCode: 1 });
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
  assert.match(p, /\n\nREVIEWER FEEDBACK \(exact\):\nSonar S1481 unused var\n\n/);
  assert.match(p, /helpers orphan/);
  assert.equal(f.calls[0]!.cwd, dir);
});

test("prompt omits retry text when no retryReason", async () => {
  const dir = makeRepo();
  const f = fakeTirion();
  await runSurgeon(base(dir, f));
  assert.doesNotMatch(f.calls[0]!.prompt, /sent this back/);
});
