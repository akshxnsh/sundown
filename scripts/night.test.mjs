import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_BIN } from "../src/tools/bins.ts";
import { backoffSecFor, killTree, supervise } from "./night.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const RUN_ID = "night-t";

// Fake run.ts: plan[i] = { meta, summary, exit } for the i-th invocation; argv of every call is recorded.
const FAKE_RUN = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [, , cmd, ...rest] = process.argv;
const id = rest[rest.indexOf("--run-id") + 1];
const plan = JSON.parse(readFileSync(process.env.FAKE_PLAN, "utf8"));
const n = existsSync(process.env.FAKE_COUNT) ? Number(readFileSync(process.env.FAKE_COUNT, "utf8")) : 0;
writeFileSync(process.env.FAKE_COUNT, String(n + 1));
appendFileSync(process.env.FAKE_CALLS, JSON.stringify([cmd, ...rest]) + "\\n");
const p = plan[Math.min(n, plan.length - 1)];
const logPath = "2026-01-01/" + id + ".jsonl";
if (p.meta) {
  mkdirSync(join("runs", "crew", id), { recursive: true });
  writeFileSync(join("runs", "crew", id, "meta.json"), JSON.stringify({ runId: id, targetName: "t", logPath }));
}
if (p.summary) {
  mkdirSync(join("runs", "2026-01-01"), { recursive: true });
  appendFileSync(join("runs", logPath), JSON.stringify({ ts: "x", runId: id, agent: "system", event: "run_summary", data: {} }) + "\\n");
}
console.log("fake run " + cmd + " #" + n);
process.exit(p.exit ?? 0);
`;
const FAKE_PRE = `
import { writeFileSync } from "node:fs";
if (process.env.PRE_MARK) writeFileSync(process.env.PRE_MARK, "ran");
if (process.env.PRE_ARGS) writeFileSync(process.env.PRE_ARGS, JSON.stringify(process.argv.slice(2)));
console.log("fake preflight output");
process.exit(Number(process.env.PRE_EXIT ?? 0));
`;

const readJsonl = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function setup(plan, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sundown-night-"));
  const work = join(dir, "work");
  mkdirSync(work);
  writeFileSync(join(dir, "fake-run.mjs"), FAKE_RUN);
  writeFileSync(join(dir, "fake-pre.mjs"), FAKE_PRE);
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  const calls = join(dir, "calls.jsonl");
  const env = { ...process.env, FAKE_PLAN: join(dir, "plan.json"), FAKE_COUNT: join(dir, "count"), FAKE_CALLS: calls, PRE_MARK: join(dir, "pre-mark"), ...extraEnv };
  const sleeps = [];
  let clock = 1_800_000_000_000;
  const advance = (ms) => { clock += ms; };
  const opts = {
    target: "t", runId: RUN_ID, cwd: work, runTs: join(dir, "fake-run.mjs"), preflightTs: join(dir, "fake-pre.mjs"),
    env, preflightEnv: env, out: () => {}, now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; }, pollMs: 20,
  };
  const events = () => {
    const metaP = join(work, "runs", "crew", RUN_ID, "meta.json");
    if (!existsSync(metaP)) return [];
    return readJsonl(join(work, "runs", JSON.parse(readFileSync(metaP, "utf8")).logPath));
  };
  return { dir, work, opts, sleeps, advance, events, calls: () => readJsonl(calls), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("backoff doubles from 30s and caps at 300s", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(backoffSecFor), [30, 60, 120, 240, 300, 300]);
});

test("preflight gets --target by default and --night [--night-file] when the extra args have --night", async () => {
  const cases = [
    [[], ["--target", "t"]],
    [["--night"], ["--night"]],
    [["--night", "--night-file", "n.yml", "--until", "06:00"], ["--night", "--night-file", "n.yml"]],
  ];
  for (const [extraArgs, want] of cases) {
    const s = setup([{ meta: true, summary: true }]);
    try {
      const argsFile = join(s.dir, "pre-args");
      const env = { ...s.opts.env, PRE_ARGS: argsFile };
      await supervise({ ...s.opts, env, preflightEnv: env, extraArgs });
      assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), want);
    } finally { s.done(); }
  }
});

test("preflight failure: exit 2, nothing started", async () => {
  const s = setup([{ meta: true, summary: true }], { PRE_EXIT: "1" });
  try {
    assert.equal(await supervise(s.opts), 2);
    assert.equal(s.calls().length, 0);
  } finally { s.done(); }
});

test("crash after meta.json: restarts with resume, not start; supervisor events logged", async () => {
  const s = setup([{ meta: true, exit: 1 }, { meta: true, summary: true, exit: 0 }]);
  try {
    assert.equal(await supervise(s.opts), 0);
    assert.deepEqual(s.calls().map((c) => c[0]), ["start", "resume"]);
    assert.ok(s.calls()[0].includes("--skip-preflight"));
    assert.deepEqual(s.sleeps.slice(0, 30), Array(30).fill(1000));
    const names = s.events().map((e) => e.event);
    assert.deepEqual(names.filter((n) => n.startsWith("supervisor_")), ["supervisor_start", "supervisor_restart", "supervisor_end"]);
    const restart = s.events().find((e) => e.event === "supervisor_restart");
    assert.deepEqual(restart.data, { attempt: 1, exitCode: 1, signal: null, backoffSec: 30, mode: "resume" });
    assert.ok(!existsSync(join(s.work, "runs", "crew", RUN_ID, "night.lock")));
  } finally { s.done(); }
});

test("died before meta.json: start again", async () => {
  const s = setup([{ exit: 1 }, { meta: true, summary: true }]);
  try {
    assert.equal(await supervise(s.opts), 0);
    assert.deepEqual(s.calls().map((c) => c[0]), ["start", "start"]);
    assert.equal(s.events().find((e) => e.event === "supervisor_restart").data.mode, "start");
  } finally { s.done(); }
});

test("start exit 2 is fatal, not retried", async () => {
  const s = setup([{ exit: 2 }]);
  try {
    assert.equal(await supervise(s.opts), 2);
    assert.equal(s.calls().length, 1);
  } finally { s.done(); }
});

test("run_summary present with non-zero exit: not restarted", async () => {
  const s = setup([{ meta: true, summary: true, exit: 1 }]);
  try {
    assert.equal(await supervise(s.opts), 0);
    assert.equal(s.calls().length, 1);
  } finally { s.done(); }
});

test("STOP file: kills child, logs supervisor_stop, exit 0, no restart", async () => {
  const s = setup([{ meta: true, exit: 1 }]);
  try {
    // child hangs: replace the fake run with a sleeper that still creates meta.json
    writeFileSync(join(s.dir, "fake-run.mjs"), `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("runs/crew/${RUN_ID}", { recursive: true });
writeFileSync("runs/crew/${RUN_ID}/meta.json", JSON.stringify({ runId: "${RUN_ID}", targetName: "t", logPath: "2026-01-01/${RUN_ID}.jsonl" }));
setInterval(() => {}, 1000);`);
    const p = supervise(s.opts);
    const stop = join(s.work, "runs", "crew", RUN_ID, "STOP");
    for (let i = 0; i < 200 && !existsSync(join(s.work, "runs", "crew", RUN_ID, "meta.json")); i++) await new Promise((r) => setTimeout(r, 25));
    writeFileSync(stop, "");
    assert.equal(await p, 0);
    const names = s.events().map((e) => e.event);
    assert.ok(names.includes("supervisor_stop"));
    assert.ok(!names.includes("supervisor_restart"));
    assert.ok(!existsSync(join(s.work, "runs", "crew", RUN_ID, "night.lock")));
  } finally { s.done(); }
});

test("second live copy exits 3; dead pid is taken over", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    const crew = join(s.work, "runs", "crew", RUN_ID);
    mkdirSync(crew, { recursive: true });
    writeFileSync(join(crew, "night.lock"), JSON.stringify({ pid: process.pid, startedAt: "x" }));
    assert.equal(await supervise(s.opts), 3);
    assert.equal(s.calls().length, 0);
    assert.ok(existsSync(join(crew, "night.lock")), "live lock untouched");

    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(join(crew, "night.lock"), JSON.stringify({ pid: Number(dead.stdout), startedAt: "x" }));
    assert.equal(await supervise(s.opts), 0);
    assert.ok(s.events().some((e) => e.event === "supervisor_takeover"));
    assert.ok(!existsSync(join(crew, "night.lock")));
  } finally { s.done(); }
});

test("6th restart within an hour gives up (exit 1); spread-out restarts continue", async () => {
  const s = setup([{ meta: true, exit: 1 }]);
  try {
    assert.equal(await supervise(s.opts), 1);
    assert.equal(s.calls().length, 6); // start + 5 resumes, the 6th restart is refused
    assert.equal(s.events().filter((e) => e.event === "supervisor_restart").length, 5);
  } finally { s.done(); }

  const t = setup([{ meta: true, exit: 1 }]);
  try {
    // each child run "takes" 20 minutes of fake clock, so no more than 3 restarts fall in any hour
    const o = { ...t.opts, env: (attempt) => { t.advance(20 * 60_000); return { ...t.opts.env }; } };
    writeFileSync(join(t.dir, "plan.json"), JSON.stringify([...Array(9).fill({ meta: true, exit: 1 }), { meta: true, summary: true }]));
    assert.equal(await supervise(o), 0);
    assert.equal(t.calls().length, 10);
  } finally { t.done(); }
});

test("KILL TEST: hard-kill the run's process tree during the Surgeon step; supervisor resumes, effects exactly once", { timeout: 240_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "sundown-night-kill-"));
  try {
    const repo = join(tmp, "repo");
    const work = join(tmp, "work");
    mkdirSync(work);
    const effectsFile = join(tmp, "effects.jsonl");
    const callsFile = join(tmp, "tirion-calls.jsonl");
    const FLAG = "fake_flag";
    const git = (...args) => {
      const r = spawnSync(GIT_BIN, ["-c", "user.name=night", "-c", "user.email=night@example.com", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout;
    };
    spawnSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
    writeFileSync(join(repo, "flags.txt"), `${FLAG}=on\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");

    const baseEnv = { ...process.env, SUNDOWN_FAKE: "1", SUNDOWN_FAKE_REPO: repo, SUNDOWN_FAKE_EFFECTS: effectsFile, FAKE_EDIT_FILE: "flags.txt", FAKE_CALLS: callsFile };
    const sessionFile = join(repo, ".git", "sundown", `${FLAG}.session.json`);
    const sessionId = () => { try { return JSON.parse(readFileSync(sessionFile, "utf8")).sessionId ?? null; } catch { return null; } };
    let sessionBefore = null;
    let killed = false;

    const code = await supervise({
      target: "fake", runId: "night-kill", cwd: work, out: () => {},
      preflightTs: (() => { const p = join(tmp, "ok-preflight.mjs"); writeFileSync(p, "process.exit(0);\n"); return p; })(),
      env: (attempt) => (attempt === 0 ? { ...baseEnv, FAKE_DELAY_MS: "120000" } : baseEnv),
      sleep: async () => {},
      onSpawn: (child, { attempt }) => {
        if (attempt !== 0) return;
        (async () => {
          const t0 = Date.now();
          while (Date.now() - t0 < 120_000 && child.exitCode === null) {
            sessionBefore = sessionId();
            if (sessionBefore && existsSync(callsFile) && readFileSync(callsFile, "utf8").trim() !== "") { killed = true; killTree(child.pid); return; }
            await new Promise((r) => setTimeout(r, 100));
          }
        })();
      },
    });
    assert.ok(killed, "kill happened while the Surgeon step ran");
    assert.equal(code, 0);

    const meta = JSON.parse(readFileSync(join(work, "runs", "crew", "night-kill", "meta.json"), "utf8"));
    const events = readJsonl(join(work, "runs", meta.logPath));
    const effects = readJsonl(effectsFile);
    const times = (step) => effects.filter((e) => e.step === step).length;
    const stepDone = (step) => events.filter((e) => e.agent === "system" && e.event === "step_done" && e.data?.step === step).length;
    for (const step of ["scout", "surgeon", "court", "report"]) {
      assert.equal(times(step), 1, `${step} effect once`);
      assert.equal(stepDone(step), 1, `${step} step_done once`);
    }
    assert.equal(Number(git("rev-list", "--count", `main..sundown/${FLAG}`).trim()), 1);
    assert.ok(events.some((e) => e.event === "supervisor_restart" && e.data.mode === "resume"));
    assert.ok(events.some((e) => e.event === "run_resume"));
    assert.ok(events.some((e) => e.event === "resume"));
    assert.ok(events.some((e) => e.event === "run_summary"));
    assert.equal(sessionId(), sessionBefore);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("publish: a finished run publishes once with the run log path", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    const seen = [];
    const publish = async (ctx) => { seen.push(ctx.logPath); return { ok: true, exitCode: 0 }; };
    assert.equal(await supervise({ ...s.opts, publish }), 0);
    assert.deepEqual(seen, [join(s.work, "runs", "2026-01-01", `${RUN_ID}.jsonl`)]);
    assert.deepEqual(s.events().find((e) => e.event === "supervisor_publish").data, { ok: true, exitCode: 0 });
  } finally { s.done(); }
});

test("publish: false disables publishing", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    assert.equal(await supervise({ ...s.opts, publish: false }), 0);
    assert.ok(!s.events().some((e) => e.event === "supervisor_publish"));
  } finally { s.done(); }
});

test("publish: a STOP-file run does not publish", async () => {
  const s = setup([{ meta: true, exit: 1 }]);
  try {
    writeFileSync(join(s.dir, "fake-run.mjs"), `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("runs/crew/${RUN_ID}", { recursive: true });
writeFileSync("runs/crew/${RUN_ID}/meta.json", JSON.stringify({ runId: "${RUN_ID}", targetName: "t", logPath: "2026-01-01/${RUN_ID}.jsonl" }));
setInterval(() => {}, 1000);`);
    let calls = 0;
    const p = supervise({ ...s.opts, publish: async () => { calls++; return { ok: true, exitCode: 0 }; } });
    const meta = join(s.work, "runs", "crew", RUN_ID, "meta.json");
    for (let i = 0; i < 200 && !existsSync(meta); i++) await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(s.work, "runs", "crew", RUN_ID, "STOP"), "");
    assert.equal(await p, 0);
    assert.equal(calls, 0);
  } finally { s.done(); }
});

test("publish: gave_up does not publish", async () => {
  const s = setup([{ meta: true, exit: 1 }]);
  try {
    let calls = 0;
    assert.equal(await supervise({ ...s.opts, publish: async () => { calls++; return { ok: true, exitCode: 0 }; } }), 1);
    assert.equal(calls, 0);
  } finally { s.done(); }
});

test("publish: a throwing or failing publish is logged as ok:false and the exit code stays 0", async () => {
  const cases = [
    [async () => { throw new Error("boom"); }, "boom"],
    [async () => ({ ok: false, exitCode: 3, reason: "exit 3" }), "exit 3"],
  ];
  for (const [publish, reason] of cases) {
    const s = setup([{ meta: true, summary: true }]);
    try {
      assert.equal(await supervise({ ...s.opts, publish }), 0);
      const ev = s.events().filter((e) => e.event === "supervisor_publish");
      assert.equal(ev.length, 1);
      assert.equal(ev[0].data.ok, false);
      assert.equal(ev[0].data.reason, reason);
      assert.ok(s.events().some((e) => e.event === "supervisor_end"));
      assert.ok(!existsSync(join(s.work, "runs", "crew", RUN_ID, "night.lock")));
    } finally { s.done(); }
  }
});

test("publish: night_end reason error (with run_summary) does not publish", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    writeFileSync(join(s.dir, "fake-run.mjs"), `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("runs/crew/${RUN_ID}", { recursive: true });
mkdirSync("runs/2026-01-01", { recursive: true });
writeFileSync("runs/crew/${RUN_ID}/meta.json", JSON.stringify({ runId: "${RUN_ID}", targetName: "t", logPath: "2026-01-01/${RUN_ID}.jsonl" }));
for (const [event, data] of [["night_end", { reason: "error" }], ["run_summary", {}]]) appendFileSync("runs/2026-01-01/${RUN_ID}.jsonl", JSON.stringify({ ts: "x", runId: "${RUN_ID}", agent: "system", event, data }) + "\\n");`);
    let calls = 0;
    assert.equal(await supervise({ ...s.opts, publish: async () => { calls++; return { ok: true, exitCode: 0 }; } }), 0);
    assert.equal(calls, 0);
  } finally { s.done(); }
});

test("publish and archive: a night_end error followed by a later night_end repos_exhausted does both", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    writeFileSync(join(s.dir, "fake-run.mjs"), `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("runs/crew/${RUN_ID}", { recursive: true });
mkdirSync("runs/2026-01-01", { recursive: true });
writeFileSync("runs/crew/${RUN_ID}/meta.json", JSON.stringify({ runId: "${RUN_ID}", targetName: "t", logPath: "2026-01-01/${RUN_ID}.jsonl" }));
for (const [event, data] of [["night_end", { reason: "error" }], ["night_end", { reason: "repos_exhausted" }], ["run_summary", {}]]) appendFileSync("runs/2026-01-01/${RUN_ID}.jsonl", JSON.stringify({ ts: "x", runId: "${RUN_ID}", agent: "system", event, data }) + "\\n");`);
    const done = [];
    const publish = async () => { done.push("publish"); return { ok: true, exitCode: 0 }; };
    const archive = async () => { done.push("archive"); return { ok: true, branch: "b" }; };
    assert.equal(await supervise({ ...s.opts, publish, archive }), 0);
    assert.deepEqual(done, ["publish", "archive"]);
  } finally { s.done(); }
});

test("archive: a finished run archives once, after publish, with date and runId", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    const order = [];
    const seen = [];
    const publish = async () => { order.push("publish"); return { ok: true, exitCode: 0 }; };
    const archive = async (ctx) => { order.push("archive"); seen.push(ctx); return { ok: true, branch: "official/" + RUN_ID }; };
    assert.equal(await supervise({ ...s.opts, publish, archive }), 0);
    assert.deepEqual(order, ["publish", "archive"]);
    assert.equal(seen[0].date, "2026-01-01");
    assert.equal(seen[0].runId, RUN_ID);
    assert.deepEqual(s.events().find((e) => e.event === "supervisor_archive").data, { ok: true, branch: "official/" + RUN_ID });
  } finally { s.done(); }
});

test("archive: absent or false archive is not called", async () => {
  for (const extra of [{}, { archive: false }]) {
    const s = setup([{ meta: true, summary: true }]);
    try {
      assert.equal(await supervise({ ...s.opts, publish: async () => ({ ok: true, exitCode: 0 }), ...extra }), 0);
      assert.ok(!s.events().some((e) => e.event === "supervisor_archive"));
    } finally { s.done(); }
  }
});

test("archive: a STOP-file run does not archive", async () => {
  const s = setup([{ meta: true, exit: 1 }]);
  try {
    writeFileSync(join(s.dir, "fake-run.mjs"), `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("runs/crew/${RUN_ID}", { recursive: true });
writeFileSync("runs/crew/${RUN_ID}/meta.json", JSON.stringify({ runId: "${RUN_ID}", targetName: "t", logPath: "2026-01-01/${RUN_ID}.jsonl" }));
setInterval(() => {}, 1000);`);
    let calls = 0;
    const p = supervise({ ...s.opts, archive: async () => { calls++; return { ok: true, branch: "b" }; } });
    const meta = join(s.work, "runs", "crew", RUN_ID, "meta.json");
    for (let i = 0; i < 200 && !existsSync(meta); i++) await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(s.work, "runs", "crew", RUN_ID, "STOP"), "");
    assert.equal(await p, 0);
    assert.equal(calls, 0);
  } finally { s.done(); }
});

test("archive: a throwing archive is logged as ok:false and the exit code stays 0", async () => {
  const s = setup([{ meta: true, summary: true }]);
  try {
    assert.equal(await supervise({ ...s.opts, archive: async () => { throw new Error("boom"); } }), 0);
    const ev = s.events().filter((e) => e.event === "supervisor_archive");
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].data, { ok: false, reason: "boom" });
  } finally { s.done(); }
});
