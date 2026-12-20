// Overnight supervisor for a Sundown run: starts `run.ts`, restarts it with `resume` when it dies without finishing.
// Usage: node scripts/night.mjs --target <name> [--run-id id] [--max-restarts-per-hour 5] [-- extra run.ts start args]
// With `--night` in the extra args, preflight runs `preflight.ts --night [--night-file path]` (all repos) instead of `--target <name>`.
// Foreground process; changes no system settings. Exit: 0 finished/stopped, 1 gave up, 2 preflight failed or start exit 2, 3 another copy is live.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRunLog } from "../src/log.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const win = process.platform === "win32";
const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR_MS = 3_600_000;
const SAFE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

/** Backoff before restart number `n` (1-based): 30s, 60s, 120s, 240s, then 300s. */
export const backoffSecFor = (n) => Math.min(30 * 2 ** (n - 1), 300);

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** Kill a child and everything it started. */
export function killTree(pid) {
  if (!pid) return;
  if (win) spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  }
}

/**
 * Supervise one run. Injectable: sleep, now (ms), env, signal (AbortSignal = SIGINT/SIGTERM), out, onSpawn.
 * Returns the supervisor's exit code.
 */
export async function supervise(o) {
  const cwd = resolve(o.cwd ?? process.cwd());
  const runTs = o.runTs ?? join(root, "src", "cli", "run.ts");
  const preflightTs = o.preflightTs ?? join(root, "src", "cli", "preflight.ts");
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? (() => Date.now());
  const maxRestarts = o.maxRestartsPerHour ?? 5;
  const pollMs = o.pollMs ?? 500;
  const extra = o.extraArgs ?? [];
  const out = o.out ?? ((s) => process.stdout.write(s));
  const runId = o.runId ?? `run-${o.target}-${now()}`;
  if (!SAFE_ID.test(runId)) throw new Error(`invalid --run-id ${JSON.stringify(runId)}`);
  const runsDir = resolve(cwd, "runs");
  const crewDir = join(runsDir, "crew", runId);
  const metaPath = join(crewDir, "meta.json");
  const lockPath = join(crewDir, "night.lock");
  const stopPath = join(crewDir, "STOP");
  const supLog = join(runsDir, new Date(now()).toISOString().slice(0, 10), `${runId}.supervisor.log`);
  mkdirSync(dirname(supLog), { recursive: true });

  const say = (msg) => {
    const line = `[night] ${msg}\n`;
    out(line);
    appendFileSync(supLog, line);
  };

  // Events go to the run jsonl once meta.json says where it is; until then they wait.
  const pending = [];
  const emit = (event, data) => {
    pending.push({ agent: "system", event, data });
    if (!existsSync(metaPath)) return;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const log = createRunLog(resolve(runsDir, meta.logPath), runId, runsDir);
      while (pending.length > 0) log.write(pending.shift());
    } catch { /* meta half-written: flushed with the next event */ }
  };
  const finished = () => {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const file = resolve(runsDir, meta.logPath);
      if (!existsSync(file)) return false;
      return readFileSync(file, "utf8").split("\n").some((l) => {
        if (!l.trim()) return false;
        try { const e = JSON.parse(l); return e.event === "run_summary" || e.event === "run_end"; } catch { return false; }
      });
    } catch { return false; }
  };
  const stopRequested = () => !!o.signal?.aborted || existsSync(stopPath);

  // preflight: a night run checks every repo on the night list; otherwise just the target
  const argAfter = (name) => { const i = extra.indexOf(name); return i === -1 ? undefined : extra[i + 1]; };
  const nightFile = argAfter("--night-file");
  const preflightArgs = extra.includes("--night") ? ["--night", ...(nightFile === undefined ? [] : ["--night-file", nightFile])] : ["--target", o.target];
  const pre = spawnSync(process.execPath, [preflightTs, ...preflightArgs], { cwd, env: { ...process.env, ...(o.preflightEnv ?? {}) }, encoding: "utf8", windowsHide: true });
  if (pre.status !== 0) {
    out(`${pre.stdout ?? ""}${pre.stderr ?? ""}`);
    say(`preflight failed (exit ${pre.status}); nothing started`);
    return 2;
  }

  // lock
  mkdirSync(crewDir, { recursive: true });
  if (existsSync(lockPath)) {
    let prev = null;
    try { prev = JSON.parse(readFileSync(lockPath, "utf8")); } catch { /* unreadable lock = stale */ }
    if (prev && pidAlive(prev.pid)) {
      say(`another night.mjs (pid ${prev.pid}) is running run ${runId}; exiting`);
      return 3;
    }
    say(`taking over stale lock${prev ? ` of dead pid ${prev.pid}` : ""}`);
    emit("supervisor_takeover", { previousPid: prev?.pid ?? null, previousStartedAt: prev?.startedAt ?? null, pid: process.pid });
  }
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() }));

  const baseArgs = (mode) => mode === "resume"
    ? [runTs, "resume", "--run-id", runId]
    : [runTs, "start", "--target", o.target, "--run-id", runId, "--skip-preflight", ...extra];

  const runChild = (mode, attempt) => new Promise((done) => {
    const env = typeof o.env === "function" ? o.env(attempt, mode) : { ...process.env, ...(o.env ?? {}) };
    const child = spawn(process.execPath, baseArgs(mode), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: !win, windowsHide: true });
    const tee = (d) => { out(d); try { appendFileSync(supLog, d); } catch { /* log dir gone */ } };
    child.stdout.on("data", tee);
    child.stderr.on("data", tee);
    let killed = false;
    const timer = setInterval(() => {
      if (!killed && stopRequested()) { killed = true; killTree(child.pid); }
    }, pollMs);
    const end = (code, signal) => { clearInterval(timer); done({ code, signal }); };
    child.on("error", () => end(-1, null));
    child.on("close", (code, signal) => end(code, signal));
    o.onSpawn?.(child, { attempt, mode });
  });

  // sleep in 1s slices so STOP is noticed during backoff
  const wait = async (sec) => {
    for (let left = sec; left > 0 && !stopRequested(); left--) await sleep(1000);
  };

  if (win) say("Keep the PC awake: Sleep must be Never (docs/runbook-night.md)");
  say(`run ${runId}, log ${supLog}`);
  emit("supervisor_start", { pid: process.pid, target: o.target, maxRestartsPerHour: maxRestarts });

  const restarts = [];
  let code = 0;
  let attempt = 0;
  let reason = "finished";
  try {
    for (;;) {
      if (stopRequested()) { reason = "stopped"; emit("supervisor_stop", { by: o.signal?.aborted ? "signal" : "STOP file" }); say("stop requested"); rmSync(stopPath, { force: true }); break; }
      const mode = existsSync(metaPath) ? "resume" : "start";
      say(`${mode === "resume" ? "resuming" : "starting"} run ${runId}`);
      const r = await runChild(mode, attempt);
      if (stopRequested()) {
        reason = "stopped";
        emit("supervisor_stop", { by: o.signal?.aborted ? "signal" : "STOP file", exitCode: r.code, signal: r.signal });
        say("stopped; child tree killed, not restarting");
        rmSync(stopPath, { force: true });
        break;
      }
      if (finished()) { reason = "finished"; say(`run ${runId} finished (child exit ${r.code})`); break; }
      if (mode === "start" && r.code === 2) { reason = "start_exit_2"; code = 2; say("start exited 2 (fatal); not restarting"); break; }
      const t = now();
      while (restarts.length > 0 && t - restarts[0] >= HOUR_MS) restarts.shift();
      if (restarts.length + 1 > maxRestarts) {
        reason = "gave_up";
        code = 1;
        say(`giving up: ${restarts.length + 1} restarts within an hour, last exit code ${r.code ?? r.signal}, see ${supLog}`);
        break;
      }
      restarts.push(t);
      attempt++;
      const backoffSec = backoffSecFor(restarts.length);
      const nextMode = existsSync(metaPath) ? "resume" : "start";
      const data = { attempt, exitCode: r.code, signal: r.signal, backoffSec, mode: nextMode };
      say(`supervisor_restart ${JSON.stringify(data)}`);
      emit("supervisor_restart", data);
      await wait(backoffSec);
    }
  } finally {
    emit("supervisor_end", { reason, exitCode: code, restarts: attempt });
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      if (lock.pid === process.pid) rmSync(lockPath, { force: true });
    } catch { /* already gone */ }
  }
  return code;
}

export async function main(argv = process.argv.slice(2)) {
  const dd = argv.indexOf("--");
  const own = dd === -1 ? argv : argv.slice(0, dd);
  const extraArgs = dd === -1 ? [] : argv.slice(dd + 1);
  const opt = (name) => { const i = own.indexOf(name); return i === -1 ? undefined : own[i + 1]; };
  const target = opt("--target");
  if (!target) { console.log("usage: node scripts/night.mjs --target <name> [--run-id id] [--max-restarts-per-hour 5] [-- extra run.ts start args]"); return 2; }
  const max = opt("--max-restarts-per-hour");
  const ac = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => ac.abort());
  return supervise({ target, runId: opt("--run-id"), maxRestartsPerHour: max === undefined ? 5 : Number(max), extraArgs, signal: ac.signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
