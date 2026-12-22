import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_BIN } from "../tools/bins.ts";
import { buildFacts } from "../editor/facts.ts";
import { buildNightJson } from "../report/nightJson.ts";
import { renderSlack } from "../report/render.ts";
import { reduceEvents } from "../watch/state.ts";
import type { LogEvent } from "../types.ts";
import { goAdapter } from "../targets/go.ts";
import { courtStateStore, deriveSurgeonCommit, fakeEnv, main, realDeps, resetToSurgeonCommit, resumeNight, resumeRun, startNight, startRun, summarize } from "./run.ts";
import type { RunEnv } from "./run.ts";
import { runFlags } from "../crew/steps.ts";
import { stepStorage } from "../crew/stepAbort.ts";
import { defaultRunner } from "../agents/court.ts";
import type { QueueEntry } from "../types.ts";
import { existsSync, copyFileSync, mkdirSync } from "node:fs";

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

test("realDeps discardLeftovers drops uncommitted work but keeps tool caches", async () => {
  const repo = mkdtempSync(join(tmpdir(), "sundown-discard-"));
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  writeFileSync(join(repo, "a.txt"), "2\n");
  writeFileSync(join(repo, "new.txt"), "n\n");
  for (const dir of [".gocache-tmp", ".tirion-home"]) {
    mkdirSync(join(repo, dir));
    writeFileSync(join(repo, dir, "keep"), "k\n");
  }
  const d = realDeps({ repo: "o/r", targetName: "t", repoDir: repo, baseBranch: "main", generatedPaths: [], sonarProjectKey: "k", adapter: goAdapter, log: { write: () => undefined } });
  await d.discardLeftovers!();
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8").trim(), "1");
  assert.equal(existsSync(join(repo, "new.txt")), false);
  assert.ok(existsSync(join(repo, ".gocache-tmp", "keep")));
  assert.ok(existsSync(join(repo, ".tirion-home", "keep")));
});

/** A clone-like repo on main with a reachable local origin, plus realDeps over it. */
function prepareFixture(events: { event: string }[] = [], sleep?: (ms: number) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "sundown-prepare-"));
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  execFileSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
  writeFileSync(join(repo, "a.txt"), "1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  execFileSync(GIT_BIN, ["clone", "-q", "--bare", repo, origin], { windowsHide: true });
  git(repo, "remote", "add", "origin", origin);
  const log = { write: (e: { event: string }) => events.push(e) };
  const real = realDeps({ repo: "o/r", targetName: "t", repoDir: repo, baseBranch: "main", generatedPaths: [], sonarProjectKey: "k", adapter: goAdapter, log, ...(sleep ? { sleep } : {}) });
  return { root, repo, origin, log, real };
}

const flagEntry = (flag: string): QueueEntry => ({ repo: "t", flag, decision: "queued", evidence: ["a.txt:1"], baselineTests: [] });
const surgeryFor = (flag: string) => ({ branch: `sundown/${flag}`, tirionSessionId: "sess-12345678", filesChanged: [], linesRemoved: 0, linesAdded: 1, tirionOk: true });
const stubSteps = {
  runCourtLoop: async () => ({ outcome: "ready" as const, attempt: 1, checks: [] }),
  report: async () => ({ ok: true }),
};

test("a flag that fails leaves nothing behind for the next flag", async () => {
  const f = prepareFixture();
  const flags = [flagEntry("flag_a"), flagEntry("flag_b")];
  const out = await runFlags({
    target: { name: "t", repoDir: f.repo, baseBranch: "main" },
    entries: flags,
    log: f.log,
    runsDir: join(f.root, "runs"),
    deps: {
      ...stubSteps,
      prepareRepo: f.real.prepareRepo!,
      runSurgeon: async (o) => {
        if (o.flag === "flag_a") {
          git(f.repo, "switch", "-q", "-c", "sundown/flag_a");
          writeFileSync(join(f.repo, "a.txt"), "half done\n");
          writeFileSync(join(f.repo, "a_new.txt"), "n\n");
          throw new Error("boom");
        }
        assert.equal(git(f.repo, "status", "--porcelain"), "");
        assert.equal(git(f.repo, "branch", "--show-current").trim(), "main");
        git(f.repo, "switch", "-q", "-c", "sundown/flag_b");
        writeFileSync(join(f.repo, "b.txt"), "b\n");
        git(f.repo, "add", "-A");
        git(f.repo, "commit", "-q", "-m", "remove flag_b");
        return surgeryFor(o.flag);
      },
    },
  });
  assert.deepEqual(out.map((o) => [o.flag, o.status]), [["flag_a", "failed"], ["flag_b", "done"]]);
  assert.equal(git(f.repo, "diff", "--name-only", "main", "sundown/flag_b").trim(), "b.txt");
});

test("a resumed flag with surgeon not finished keeps its uncommitted edits and loses a stale index.lock", async () => {
  const f = prepareFixture();
  let calls = 0;
  const opts = {
    target: { name: "t", repoDir: f.repo, baseBranch: "main" },
    entries: [flagEntry("flag_a")],
    log: f.log,
    runsDir: join(f.root, "runs"),
    deps: {
      ...stubSteps,
      prepareRepo: f.real.prepareRepo!,
      runSurgeon: async (o: { flag: string }) => {
        if (++calls === 1) {
          git(f.repo, "switch", "-q", "-c", "sundown/flag_a");
          writeFileSync(join(f.repo, "a.txt"), "half done\n");
          writeFileSync(join(f.repo, ".git", "index.lock"), "");
          throw new Error("killed");
        }
        assert.equal(existsSync(join(f.repo, ".git", "index.lock")), false);
        assert.equal(readFileSync(join(f.repo, "a.txt"), "utf8"), "half done\n");
        assert.equal(git(f.repo, "branch", "--show-current").trim(), "sundown/flag_a");
        return surgeryFor(o.flag);
      },
    },
  };
  assert.equal((await runFlags(opts))[0]!.status, "failed");
  assert.equal((await runFlags(opts))[0]!.status, "done");
  assert.equal(calls, 2);
});

test("a resume discards another flag's uncommitted edits, and the owner keeps its own", async () => {
  const f = prepareFixture();
  const calls: string[] = [];
  const opts = {
    target: { name: "t", repoDir: f.repo, baseBranch: "main" },
    entries: [flagEntry("flag_a"), flagEntry("flag_b")],
    log: f.log,
    runsDir: join(f.root, "runs"),
    deps: {
      ...stubSteps,
      prepareRepo: f.real.prepareRepo!,
      runSurgeon: async (o: { flag: string }) => {
        calls.push(o.flag);
        // flag_a fails, then flag_b is interrupted with edits; on resume flag_a runs first.
        if (calls.length <= 2) {
          git(f.repo, "switch", "-q", "-c", `sundown/${o.flag}`);
          writeFileSync(join(f.repo, "a.txt"), `${o.flag} half done\n`);
          writeFileSync(join(f.repo, `${o.flag}.new`), "n\n");
          throw new Error("boom");
        }
        assert.equal(git(f.repo, "status", "--porcelain"), "");
        return surgeryFor(o.flag);
      },
    },
  };
  assert.deepEqual((await runFlags(opts)).map((o) => o.status), ["failed", "failed"]);
  assert.deepEqual((await runFlags(opts)).map((o) => o.status), ["done", "done"]);
  assert.deepEqual(calls, ["flag_a", "flag_b", "flag_a", "flag_b"]);
});

test("a resume keeps the interrupted flag's edits when an earlier flag is already finished", async () => {
  const f = prepareFixture();
  let bCalls = 0;
  const opts = {
    target: { name: "t", repoDir: f.repo, baseBranch: "main" },
    entries: [flagEntry("flag_a"), flagEntry("flag_b")],
    log: f.log,
    runsDir: join(f.root, "runs"),
    deps: {
      ...stubSteps,
      prepareRepo: f.real.prepareRepo!,
      runSurgeon: async (o: { flag: string }) => {
        if (o.flag === "flag_b") {
          if (++bCalls === 1) {
            writeFileSync(join(f.repo, "a.txt"), "half done\n");
            throw new Error("killed");
          }
          assert.equal(readFileSync(join(f.repo, "a.txt"), "utf8"), "half done\n");
        }
        return surgeryFor(o.flag);
      },
    },
  };
  assert.deepEqual((await runFlags(opts)).map((o) => o.status), ["done", "failed"]);
  assert.deepEqual((await runFlags(opts)).map((o) => o.status), ["done", "done"]);
  assert.equal(bCalls, 2);
});

test("realDeps prepareRepo moves a flag with finished steps to its own branch when another flag owns the tree", async () => {
  const f = prepareFixture();
  git(f.repo, "branch", "sundown/flag_a");
  await f.real.prepareRepo!({ flag: "flag_b", fresh: true });
  writeFileSync(join(f.repo, "a.txt"), "b's edit\n");
  await f.real.prepareRepo!({ flag: "flag_a", fresh: false });
  assert.equal(git(f.repo, "branch", "--show-current").trim(), "sundown/flag_a");
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  writeFileSync(join(f.repo, "a.txt"), "a's edit\n");
  await f.real.prepareRepo!({ flag: "flag_a", fresh: false });
  assert.equal(readFileSync(join(f.repo, "a.txt"), "utf8"), "a's edit\n");
});

test("realDeps prepareRepo removes a stale index.lock and cleans a fresh flag's tree, keeping tool caches", async () => {
  const f = prepareFixture();
  writeFileSync(join(f.repo, "a.txt"), "2\n");
  writeFileSync(join(f.repo, "new.txt"), "n\n");
  for (const dir of [".gocache-tmp", ".tirion-home"]) {
    mkdirSync(join(f.repo, dir));
    writeFileSync(join(f.repo, dir, "keep"), "k\n");
  }
  writeFileSync(join(f.repo, ".git", "index.lock"), "");
  await f.real.prepareRepo!({ flag: "flag_a", fresh: true });
  assert.equal(existsSync(join(f.repo, ".git", "index.lock")), false);
  assert.equal(readFileSync(join(f.repo, "a.txt"), "utf8").trim(), "1");
  assert.equal(existsSync(join(f.repo, "new.txt")), false);
  assert.ok(existsSync(join(f.repo, ".gocache-tmp", "keep")));
  assert.ok(existsSync(join(f.repo, ".tirion-home", "keep")));
});

test("a stopped step's command without a container is dead before prepareRepo or discardLeftovers return", async () => {
  const f = prepareFixture();
  const late = join(f.repo, "late.txt");
  const script = "setTimeout(() => require('node:fs').writeFileSync('late.txt', 'x'), 3000)";
  for (const touchTree of [() => f.real.prepareRepo!({ flag: "flag_a", fresh: true }), () => f.real.discardLeftovers!()]) {
    const controller = new AbortController();
    let ended = false;
    const pending = stepStorage.run(controller.signal, () => defaultRunner([process.execPath, "-e", script], { cwd: f.repo, timeoutSec: 60 }))
      .then((r) => { ended = true; return r; });
    await new Promise((resolve) => setTimeout(resolve, 500)); // the command is running
    controller.abort();
    await touchTree();
    await pending;
    assert.equal(ended, true);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(existsSync(late), false);
  }
});

test("realDeps prepareRepo waits for origin and continues after 30 minutes", async () => {
  const events: { event: string }[] = [];
  const waits: number[] = [];
  let restore = () => {};
  const f = prepareFixture(events, async (ms) => { waits.push(ms); restore(); });

  // The remote comes back during the first wait.
  git(f.repo, "remote", "set-url", "origin", join(f.root, "gone.git"));
  restore = () => void git(f.repo, "remote", "set-url", "origin", f.origin);
  await f.real.prepareRepo!({ flag: "flag_a", fresh: true });
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(events, []);

  // The remote never comes back.
  git(f.repo, "remote", "set-url", "origin", join(f.root, "gone.git"));
  restore = () => {};
  waits.length = 0;
  writeFileSync(join(f.repo, "a.txt"), "2\n");
  await f.real.prepareRepo!({ flag: "flag_a", fresh: true });
  assert.ok(waits.length > 0 && waits.length <= 30);
  assert.deepEqual(events.map((e) => e.event), ["prepare_warning"]);
  assert.equal(git(f.repo, "status", "--porcelain"), "");
});

test("summarize counts a flag as held or ready by its last hold, verdict or retry event", () => {
  const held = (flag: string) => ({ event: "flag_held", flag });
  const retry = (flag: string) => ({ event: "retry_flag", flag });
  const verdict = (flag: string, outcome: string) => ({ event: "court_verdict", flag, data: { outcome } });
  const events = [
    held("ready"), retry("ready"), verdict("ready", "ready"),
    held("again"), retry("again"), held("again"),
    verdict("court", "held"), retry("court"), verdict("court", "ready"),
    held("restored"), retry("restored"), { event: "flag_held_restored", flag: "restored" },
    verdict("late", "ready"), held("late"),
  ];
  const flags = ["ready", "again", "court", "restored", "late"];
  const stillHeld = ["again", "restored", "late"];
  const counts = summarize(
    { read: () => events } as unknown as Parameters<typeof summarize>[0],
    "r",
    flags.map((flag) => ({ flag, decision: "queued" }) as QueueEntry),
    flags.map((flag) => ({ flag, status: stillHeld.includes(flag) ? "held" : "done" }) as const),
  );
  assert.deepEqual([counts.ready, counts.held], [2, 3]);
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

test("night start exits 2 when the second repo's preflight fails and creates no run directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-night-pf-"));
  const cwd = process.cwd();
  const envRoot = process.env.SUNDOWN_WORKSPACE_ROOT;
  copyFileSync(join(cwd, "sundown.targets.yml"), join(root, "sundown.targets.yml"));
  copyFileSync(join(cwd, "sundown.night.yml"), join(root, "sundown.night.yml"));
  const logs: string[] = [];
  const origLog = console.log;
  process.env.SUNDOWN_WORKSPACE_ROOT = root;
  process.chdir(root);
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  let seen: string[] = [];
  try {
    const code = await main(["start", "--night", "--run-id", "npf-1"], {
      nightPreflight: async (repos) => { seen = repos; return [{ name: "sonar", ok: true, detail: "" }, { name: `clone[${repos[1]}]`, ok: false, detail: "working tree is dirty" }]; },
    });
    assert.equal(code, 2);
  } finally {
    console.log = origLog;
    process.chdir(cwd);
    if (envRoot === undefined) delete process.env.SUNDOWN_WORKSPACE_ROOT; else process.env.SUNDOWN_WORKSPACE_ROOT = envRoot;
  }
  assert.ok(seen.length >= 2, "all repos passed in one call");
  assert.deepEqual(JSON.parse(logs.join("\n")), { ok: false, error: `preflight failed: clone[${seen[1]}]: working tree is dirty` });
  assert.equal(existsSync(join(root, "runs", "crew", "npf-1")), false);
  assert.equal(existsSync(join(root, "runs")), false);
});

test("start survives an ensureLabels failure (warning only)", async () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-labels-"));
  const cwd = process.cwd();
  const envRoot = process.env.SUNDOWN_WORKSPACE_ROOT;
  copyFileSync(join(cwd, "sundown.targets.yml"), join(root, "sundown.targets.yml"));
  const errs: string[] = [];
  const origErr = console.error;
  let called = 0;
  let cleaned = 0;
  process.env.SUNDOWN_WORKSPACE_ROOT = root;
  process.chdir(root);
  console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
  try {
    // An invalid run id makes startRun throw right after the labels step; that error must not be the labels failure.
    await assert.rejects(
      main(["start", "--target", "grafana-go", "--run-id", "../bad"], {
        preflight: async () => [{ name: "docker", ok: true, detail: "" }],
        ensureLabels: async () => { called++; throw new Error("labels boom"); },
        killContainers: async () => { cleaned++; },
      }),
      (e: Error) => !/labels boom/.test(e.message),
    );
  } finally {
    console.error = origErr;
    process.chdir(cwd);
    if (envRoot === undefined) delete process.env.SUNDOWN_WORKSPACE_ROOT; else process.env.SUNDOWN_WORKSPACE_ROOT = envRoot;
  }
  assert.equal(called, 1);
  assert.equal(cleaned, 1, "leftover containers are killed before the run starts");
  assert.ok(errs.some((l) => /labels_warning: labels boom/.test(l)));
});

// ---- organic-fill night ----

function nightHarness(o: { flagsByRepo: Record<string, string[]>; flagMin: number; startAt?: Date; failScoutOf?: string; afterSurgeon?: (flag: string, log: { write: (e: unknown) => void }) => void }) {
  const runsRoot = mkdtempSync(join(tmpdir(), "sundown-night-"));
  const repoDir = join(runsRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  const clock = { t: (o.startAt ?? new Date(2026, 11, 20, 1, 0, 0)).getTime() };
  const now = () => new Date(clock.t);
  const calls: string[] = [];
  const sleeps: number[] = [];
  const envFor = (repo: string): RunEnv => ({
    runsRoot,
    now,
    sleep: async (ms: number) => { sleeps.push(ms); },
    scout: async (s) => {
      if (o.failScoutOf === repo) {
        calls.push(`scanfail:${repo}`);
        throw new Error("scout broke");
      }
      calls.push(`scan:${repo}`);
      const out: QueueEntry[] = [];
      for (const flag of o.flagsByRepo[repo] ?? []) {
        if (s.shouldStop?.()) break;
        out.push({ repo, flag, decision: "queued", evidence: [`f.go:${flag}`], baselineTests: [] });
      }
      return out;
    },
    makeDeps: (log) => ({
      runSurgeon: async (a) => {
        calls.push(`surgeon:${a.flag}`);
        clock.t += o.flagMin * 60_000;
        o.afterSurgeon?.(a.flag, log as unknown as { write: (e: unknown) => void });
        return { branch: `sundown/${a.flag}`, tirionSessionId: "sess-12345678", filesChanged: ["a.go"], linesRemoved: 3, linesAdded: 1, tirionOk: true };
      },
      runCourtLoop: async () => ({ outcome: "ready", attempt: 1, checks: [] }),
      report: async (c) => ({ flag: c.entry.flag, outcome: c.verdict.outcome, prUrl: null }),
    }),
    target: { name: repo, repoDir, baseBranch: "main" },
  });
  const events = (runId: string) => {
    const day = (o.startAt ?? new Date(2026, 11, 20, 1, 0, 0)).toISOString().slice(0, 10);
    return readFileSync(join(runsRoot, day, `${runId}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; flag?: string; data?: any });
  };
  return { runsRoot, clock, now, calls, sleeps, envFor, events };
}

/** A crash outside Scout: setting up this repo throws, which ends the whole night. */
const killedAt = (bad: string, envFor: (repo: string) => RunEnv) => (repo: string): RunEnv => {
  if (repo === bad) throw new Error("killed");
  return envFor(repo);
};

test("night: repo 1's flags first, then repo 2 is scanned and worked, one run_summary", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1", "a2"], b: ["b1"] }, flagMin: 30 });
  const counts = await startNight(h.envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-run-1", now: h.now });
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1", "surgeon:a2", "scan:b", "surgeon:b1"]);
  const ev = h.events("night-run-1");
  assert.equal(ev.filter((e) => e.event === "run_summary").length, 1);
  assert.equal(ev.at(-1)!.event, "run_summary");
  assert.equal(ev.filter((e) => e.event === "night_repo_start").length, 2);
  assert.equal(ev.filter((e) => e.event === "night_repo_done").length, 2);
  const end = ev.filter((e) => e.event === "night_end");
  assert.equal(end.length, 1);
  assert.equal(end[0]!.data.reason, "repos_exhausted");
  assert.deepEqual(end[0]!.data.reposDone, ["a", "b"]);
  assert.deepEqual(end[0]!.data.reposNotDone, []);
  assert.equal(counts.queued, 3);
  assert.equal(counts.ready, 3);
  assert.deepEqual(h.sleeps, []);
});

test("night: two repos with the same flag name are counted separately in run_summary", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["shared"], b: ["shared"] }, flagMin: 30 });
  // Court holds repo a's flag and passes repo b's.
  const envFor = (repo: string): RunEnv => {
    const env = h.envFor(repo);
    if (repo !== "a") return env;
    return { ...env, makeDeps: (...args) => ({ ...env.makeDeps(...args), runCourtLoop: async () => ({ outcome: "held", attempt: 1, checks: [] }) }) };
  };
  const counts = await startNight(envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-run-same", now: h.now });
  assert.deepEqual([counts.queued, counts.ready, counts.held], [2, 1, 1]);
  const summary = h.events("night-run-same").find((e) => e.event === "run_summary")!.data;
  assert.deepEqual([summary.queued, summary.ready, summary.held], [2, 1, 1]);
});

test("night: the clock passing the end time between flags starts nothing more", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1", "a2"], b: ["b1"] }, flagMin: 120 });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "03:00", flagEstimateMin: 40, runId: "night-run-2", now: h.now });
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1"]);
  const ev = h.events("night-run-2");
  const end = ev.find((e) => e.event === "night_end")!;
  assert.equal(end.data.reason, "end_time");
  assert.deepEqual(end.data.reposDone, []);
  assert.deepEqual(end.data.reposNotDone, ["a", "b"]);
  assert.equal(ev.filter((e) => e.event === "run_summary").length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("night: a flag whose estimate would pass the end time is not started", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1", "a2", "a3"], b: ["b1"] }, flagMin: 50 });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "03:00", flagEstimateMin: 40, runId: "night-run-3", now: h.now });
  // 01:00 and 01:50 start with room; 02:40 + 40 min passes 03:00.
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1", "surgeon:a2"]);
  const ev = h.events("night-run-3");
  const refused = ev.filter((e) => e.event === "flag_not_started");
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.data.flag, "a3");
  assert.equal(refused[0]!.data.reason, "would not finish before the end time");
  assert.equal(ev.find((e) => e.event === "night_end")!.data.reason, "end_time");
});

test("night: no repo is scanned when the first flag could not finish before the end time", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"] }, flagMin: 30, startAt: new Date(2026, 11, 20, 2, 30, 0) });
  await startNight(h.envFor, { repos: ["a"], endTime: "03:00", flagEstimateMin: 40, runId: "night-run-3b", now: h.now });
  assert.deepEqual(h.calls, []);
  assert.equal(h.events("night-run-3b").find((e) => e.event === "night_end")!.data.reason, "end_time");
});

test("night: a list that runs out before the end time ends with repos_exhausted and never sleeps", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"] }, flagMin: 10 });
  await startNight(h.envFor, { repos: ["a"], endTime: "07:00", flagEstimateMin: 40, runId: "night-run-4", now: h.now });
  assert.equal(h.events("night-run-4").find((e) => e.event === "night_end")!.data.reason, "repos_exhausted");
  assert.deepEqual(h.sleeps, []);
});

test("night: kill and resume keeps the end time and list and does not rescan a finished repo", async () => {
  const first = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 30 });
  await assert.rejects(startNight(killedAt("b", first.envFor), { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-run-5", now: first.now }), /killed/);
  assert.deepEqual(first.calls, ["scan:a", "surgeon:a1"]);
  const metaPath = join(first.runsRoot, "crew", "night-run-5", "meta.json");
  const before = JSON.parse(readFileSync(metaPath, "utf8")).night;
  assert.deepEqual(before.repos, ["a", "b"]);

  const second = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 30, startAt: new Date(2026, 11, 20, 2, 0, 0) });
  const counts = await resumeNight((repo) => ({ ...second.envFor(repo), runsRoot: first.runsRoot }), { runId: "night-run-5", runsRoot: first.runsRoot, now: second.now });
  assert.deepEqual(second.calls, ["scan:b", "surgeon:b1"]);
  assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")).night, before);
  assert.equal(counts.queued, 2);
  assert.equal(counts.ready, 2);
  const ev = first.events("night-run-5");
  assert.equal(ev.filter((e) => e.event === "run_summary").length, 1);
  const end = ev.filter((e) => e.event === "night_end").at(-1)!;
  assert.equal(end.data.reason, "repos_exhausted");
  assert.equal(end.data.endAtIso, new Date(before.endAtMs).toISOString());
  assert.deepEqual(end.data.reposDone, ["a", "b"]);
});

const nightEnds = (ev: { event: string; data?: any }[]) => ev.filter((e) => e.event === "night_end");

test("night: a repo whose scout throws twice is logged, left not done, and the next repo still runs", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10, failScoutOf: "a" });
  const counts = await startNight(h.envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-scout-fail", now: h.now });
  assert.deepEqual(h.calls, ["scanfail:a", "scanfail:a", "scan:b", "surgeon:b1"]);
  assert.equal(counts.ready, 1);
  const ev = h.events("night-scout-fail");
  assert.deepEqual(ev.filter((e) => e.event === "night_repo_failed").map((e) => e.data), [{ repo: "a", error: "scout broke" }]);
  const ends = nightEnds(ev);
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0]!.data.reposDone, ["b"]);
  assert.deepEqual(ends[0]!.data.reposNotDone, ["a"]);
});

test("night: a repo that could not be scanned is named in night_end, Slack and the live view", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10, failScoutOf: "a" });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-scan-report", now: h.now });
  const events = h.events("night-scan-report") as unknown as LogEvent[];
  const message = "Finished, but these repos could not be scanned: a";
  const end = nightEnds(events)[0]!;
  assert.equal(end.data.reason, "repos_exhausted");
  assert.equal(end.data.message, message);

  const night = buildNightJson(events.map((event, i) => ({ event, line: i + 1 })));
  assert.equal(night.status, "completed_with_issues");
  const slack = renderSlack(night, "https://example.test/report");
  assert.ok(slack.includes(message));
  assert.ok(!slack.includes("All flags are finished"));

  const view = reduceEvents(events, { runId: "night-scan-report", now: h.now() });
  assert.equal(view.status, "completed_with_issues");
  assert.ok(view.story.text.includes(message));
  assert.ok(view.timeline.some((t) => t.text === `Night ended: ${message}`));
  assert.deepEqual(view.errors.filter((e) => e.event === "night_repo_failed").map((e) => e.text), ["Could not scan a: scout broke"]);
});

test("night: a resumed night still names the repo it could not scan", async () => {
  const first = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10, failScoutOf: "a" });
  await assert.rejects(startNight(killedAt("b", first.envFor), { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-scan-resume", now: first.now }), /killed/);
  const second = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10, failScoutOf: "a" });
  await resumeNight((repo) => ({ ...second.envFor(repo), runsRoot: first.runsRoot }), { runId: "night-scan-resume", runsRoot: first.runsRoot, now: second.now });
  assert.equal(nightEnds(first.events("night-scan-resume")).at(-1)!.data.message, "Finished, but these repos could not be scanned: a");
});

test("night: a scout that throws once is retried and the repo is worked", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"] }, flagMin: 10 });
  let failed = false;
  const envFor = (repo: string): RunEnv => {
    const env = h.envFor(repo);
    return {
      ...env,
      scout: async (s) => {
        if (failed) return env.scout(s);
        failed = true;
        throw new Error("flaky");
      },
    };
  };
  await startNight(envFor, { repos: ["a"], endTime: "07:00", flagEstimateMin: 40, runId: "night-scout-retry", now: h.now });
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1"]);
  const ev = h.events("night-scout-retry");
  assert.equal(ev.filter((e) => e.event === "night_repo_failed").length, 0);
  assert.deepEqual(nightEnds(ev)[0]!.data.reposDone, ["a"]);
});

test("night: a usage limit that did not clear ends with limit_exhausted and scans no further repo", async () => {
  const h = nightHarness({
    flagsByRepo: { a: ["a1"], b: ["b1"] },
    flagMin: 10,
    afterSurgeon: (_f, log) => log.write({ agent: "system", event: "limit_wall_exhausted", data: { totalWaitedSec: 1, maxTotalWaitSec: 1 } }),
  });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-lim", now: h.now });
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1"]);
  const ends = nightEnds(h.events("night-lim"));
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.data.reason, "limit_exhausted");
  assert.equal(typeof ends[0]!.data.endedAtIso, "string");
  assert.deepEqual(ends[0]!.data.reposNotDone, ["a", "b"]);
});

test("night: a thrown error writes one night_end with the message, rethrows, and writes no run_summary", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"] }, flagMin: 10 });
  const envFor = (repo: string): RunEnv => ({ ...h.envFor(repo), makeDeps: () => { throw new Error("killed"); } });
  await assert.rejects(startNight(envFor, { repos: ["a"], endTime: "07:00", flagEstimateMin: 40, runId: "night-err", now: h.now }), /killed/);
  const ev = h.events("night-err");
  const ends = nightEnds(ev);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.data.reason, "error");
  assert.equal(ends[0]!.data.message, "killed");
  assert.equal(typeof ends[0]!.data.endedAtIso, "string");
  assert.equal(ev.filter((e) => e.event === "run_summary").length, 0);
});

test("night: an abort signal starts no further flag and ends with stopped", async () => {
  const ac = new AbortController();
  const h = nightHarness({ flagsByRepo: { a: ["a1", "a2"], b: ["b1"] }, flagMin: 10, afterSurgeon: () => ac.abort() });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-stop", now: h.now, signal: ac.signal });
  assert.deepEqual(h.calls, ["scan:a", "surgeon:a1"]);
  const ends = nightEnds(h.events("night-stop"));
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.data.reason, "stopped");
  assert.equal(typeof ends[0]!.data.endedAtIso, "string");
});

test("night: resuming a night that already ended cleanly adds no second night_end", async () => {
  for (const [id, endTime, flagMin, reason] of [["night-res-a", "07:00", 10, "repos_exhausted"], ["night-res-b", "03:00", 120, "end_time"]] as const) {
    const h = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin });
    await startNight(h.envFor, { repos: ["a", "b"], endTime, flagEstimateMin: 40, runId: id, now: h.now });
    await resumeNight(h.envFor, { runId: id, runsRoot: h.runsRoot, now: h.now });
    const ends = nightEnds(h.events(id));
    assert.equal(ends.length, 1);
    assert.equal(ends[0]!.data.reason, reason);
  }
});

test("night: resuming after an error night adds one more night_end and the report fact shows the later reason", async () => {
  const first = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10 });
  await assert.rejects(startNight(killedAt("b", first.envFor), { repos: ["a", "b"], endTime: "07:00", flagEstimateMin: 40, runId: "night-res-err", now: first.now }), /killed/);
  const second = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 10 });
  await resumeNight((repo) => ({ ...second.envFor(repo), runsRoot: first.runsRoot }), { runId: "night-res-err", runsRoot: first.runsRoot, now: second.now });
  const ev = first.events("night-res-err");
  assert.deepEqual(nightEnds(ev).map((e) => e.data.reason), ["error", "repos_exhausted"]);
  const facts = buildFacts(ev.map((event, i) => ({ event: event as unknown as LogEvent, line: i + 1 })));
  assert.equal(facts.nightEnd?.reason, "repos_exhausted");
});

describe("omega switches", () => {
  const ON = { tirionWorker: false, runStore: false, courtGraph: true, scoutGraph: false, liveView: false };
  const OFF = { tirionWorker: false, runStore: false, courtGraph: false, scoutGraph: false, liveView: false };
  function harness() {
    const root = mkdtempSync(join(tmpdir(), "sundown-omega-run-"));
    const seen: unknown[] = [];
    const base = fakeEnv({ runsRoot: join(root, "runs"), repoDir: root });
    const mk = (omega?: typeof ON): RunEnv => ({
      ...base,
      ...(omega ? { omega } : {}),
      scout: async () => [],
      makeDeps: (log, o) => {
        seen.push(o?.omega);
        return base.makeDeps(log, o);
      },
    });
    const metaPath = (id: string) => join(root, "runs", "crew", id, "meta.json");
    const metaOf = (id: string) => JSON.parse(readFileSync(metaPath(id), "utf8")) as Record<string, unknown>;
    return { seen, mk, metaPath, metaOf };
  }

  test("startRun writes omega into meta.json", async () => {
    const h = harness();
    await startRun(h.mk(ON), { targetName: "fake", runId: "omega-run-1" });
    assert.deepEqual(h.metaOf("omega-run-1").omega, ON);
    assert.deepEqual(h.seen, [ON]);
  });

  test("a meta.json without omega resumes with ALL_OFF", async () => {
    const h = harness();
    await startRun(h.mk(ON), { targetName: "fake", runId: "omega-run-2" });
    const meta = h.metaOf("omega-run-2");
    delete meta.omega;
    writeFileSync(h.metaPath("omega-run-2"), JSON.stringify(meta));
    h.seen.length = 0;
    await resumeRun(h.mk(ON), { runId: "omega-run-2" });
    assert.deepEqual(h.seen, [OFF]);
  });

  test("a run started with courtGraph resumes with courtGraph even if the resume env says off", async () => {
    const h = harness();
    await startRun(h.mk(ON), { targetName: "fake", runId: "omega-run-3" });
    h.seen.length = 0;
    await resumeRun(h.mk(OFF), { runId: "omega-run-3" });
    assert.deepEqual(h.seen, [ON]);
  });

  test("startRun with env.omega undefined writes ALL_OFF into meta.json regardless of a sundown.omega.json in cwd", async () => {
    const h = harness();
    await startRun(h.mk(), { targetName: "fake", runId: "omega-run-4" });
    assert.deepEqual(h.metaOf("omega-run-4").omega, OFF);
  });
});

test("night: repos finished early end the run without sleeping, and night_end says why", async () => {
  const h = nightHarness({ flagsByRepo: { a: ["a1"], b: ["b1"] }, flagMin: 30 });
  await startNight(h.envFor, { repos: ["a", "b"], endTime: "09:00", flagEstimateMin: 40, runId: "night-early", now: h.now });
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.clock.t, new Date(2026, 11, 20, 2, 0, 0).getTime());
  const ends = nightEnds(h.events("night-early"));
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.data.reason, "repos_exhausted");
  assert.equal(ends[0]!.data.message, "All flags are finished");
});
