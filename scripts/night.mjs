// Overnight supervisor for a Sundown run: starts `run.ts`, restarts it with `resume` when it dies without finishing.
// Usage: node scripts/night.mjs --target <name> [--run-id id] [--max-restarts-per-hour 5] [--no-publish] [--no-archive] [-- extra run.ts start args]
// After publishing it archives the run log to the branch official/<runId> (scripts/archiveNight.mjs, temp worktree of origin/main);
// `--no-archive` (or `--no-publish`) turns that off. A failed archive never changes the exit code.
// When the night finishes normally (not stopped, gave up, or whose last night_end is error/stopped) it publishes the Morning Report
// by running `src/cli/publish.ts --log <run log>` once; `--no-publish` turns that off. A failed publish never changes the exit code.
// With `--night` in the extra args, preflight runs `preflight.ts --night [--night-file path]` (all repos) instead of `--target <name>`.
// Foreground process; changes no system settings. Exit: 0 finished/stopped, 1 gave up, 2 preflight failed or start exit 2, 3 another copy is live.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRunLog } from "../src/log.ts";
import { archiveNight } from "./archiveNight.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const win = process.platform === "win32";
const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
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

const PUBLISH_TIMEOUT_MS = 20 * 60_000;
const ARCHIVE_TIMEOUT_MS = 5 * 60_000;

/** Resolve with p, or reject after ms. */
function withTimeout(p, ms) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** SLACK_WEBHOOK_URL from the environment, else (Windows) the User-level variable. Never logged. */
function slackWebhookEnv(env) {
  if (env.SLACK_WEBHOOK_URL) return {};
  if (!win) return {};
  const r = spawnSync(powershell, ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('SLACK_WEBHOOK_URL','User')"], { encoding: "utf8", windowsHide: true });
  const v = r.status === 0 ? (r.stdout ?? "").trim() : "";
  return v ? { SLACK_WEBHOOK_URL: v } : {};
}

/** Run publish.ts for one run log; resolves { ok, exitCode, reason }. Output goes to ctx.tee. */
function runPublishChild(ctx) {
  return new Promise((done) => {
    let env;
    try { env = { ...process.env, ...slackWebhookEnv(process.env) }; } catch { env = { ...process.env }; }
    const child = spawn(process.execPath, [ctx.publishTs, "--log", ctx.logPath], { cwd: ctx.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: !win, windowsHide: true });
    child.stdout.on("data", ctx.tee);
    child.stderr.on("data", ctx.tee);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, ctx.timeoutMs);
    const end = (r) => { clearTimeout(timer); done(r); };
    child.on("error", (e) => end({ ok: false, exitCode: -1, reason: `spawn error: ${e.message}` }));
    child.on("close", (code) => {
      if (timedOut) end({ ok: false, exitCode: code, reason: "timeout" });
      else end(code === 0 ? { ok: true, exitCode: 0 } : { ok: false, exitCode: code, reason: `exit ${code}` });
    });
  });
}

/** Kill a child and everything it started. */
export function killTree(pid) {
  if (!pid) return;
  if (win) spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  }
}

/**
 * Supervise one run. Injectable: publish (true = real publish.ts, async (ctx) => { ok, exitCode } = fake, falsy/absent = off; main() passes true unless --no-publish), archive (same shape, ctx { cwd, runId, date, files }; main() passes true unless --no-archive/--no-publish), sleep, now (ms), env, signal (AbortSignal = SIGINT/SIGTERM), out, onSpawn.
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
  // The run log's absolute path and parsed events; null when meta.json or the log is missing.
  const readRunLog = () => {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const file = resolve(runsDir, meta.logPath);
      if (!existsSync(file)) return null;
      const events = [];
      for (const l of readFileSync(file, "utf8").split("\n")) {
        if (!l.trim()) continue;
        try { events.push(JSON.parse(l)); } catch { /* partial line */ }
      }
      return { file, events };
    } catch { return null; }
  };
  const finished = () => !!readRunLog()?.events.some((e) => e.event === "run_summary" || e.event === "run_end");
  const tee = (d) => { out(d); try { appendFileSync(supLog, d); } catch { /* log dir gone */ } };

  // The run log when the night ended normally (last night_end reason is not error/stopped), else null.
  const normalLog = () => {
    const log = readRunLog();
    const reason = log?.events.findLast((e) => e.event === "night_end")?.data?.reason;
    return !log || reason === "error" || reason === "stopped" ? null : log;
  };
  // Publish the Morning Report once after a normal finish; never throws, never changes the exit code.
  const publishStep = async () => {
    try {
      const log = normalLog();
      if (!log) return;
      say("publishing the Morning Report");
      const ctx = { logPath: log.file, cwd, tee, timeoutMs: o.publishTimeoutMs ?? PUBLISH_TIMEOUT_MS, publishTs: o.publishTs ?? join(root, "src", "cli", "publish.ts") };
      const r = await (typeof o.publish === "function" ? o.publish : runPublishChild)(ctx);
      if (r?.ok) { emit("supervisor_publish", { ok: true, exitCode: 0 }); say("publish ok"); }
      else { emit("supervisor_publish", { ok: false, exitCode: r?.exitCode ?? null, reason: r?.reason ?? "failed" }); say(`publish failed (${r?.reason ?? "failed"}); night unaffected`); }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      try { emit("supervisor_publish", { ok: false, exitCode: null, reason }); say(`publish failed (${reason}); night unaffected`); } catch { /* logging must not throw */ }
    }
  };
  // Archive the night's log into the repo (official/<runId> branch) after publish; never throws, never changes the exit code.
  const archiveStep = async () => {
    try {
      const log = normalLog();
      if (!log) return;
      say("archiving the night log");
      const date = relative(runsDir, log.file).split(sep)[0];
      const day = join(runsDir, date);
      const files = [log.file, supLog, ...["night.json", "index.html", "log.html"].map((f) => join(day, f))];
      const run = typeof o.archive === "function" ? o.archive : archiveNight;
      const r = await withTimeout(run({ cwd, runId, date, files }), o.archiveTimeoutMs ?? ARCHIVE_TIMEOUT_MS);
      if (r?.ok) { emit("supervisor_archive", { ok: true, branch: r.branch }); say(`archive ok (${r.branch})`); }
      else { emit("supervisor_archive", { ok: false, reason: r?.reason ?? "failed" }); say(`archive failed (${r?.reason ?? "failed"}); night unaffected`); }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      try { emit("supervisor_archive", { ok: false, reason }); say(`archive failed (${reason}); night unaffected`); } catch { /* logging must not throw */ }
    }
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
    if (reason === "finished" && o.publish && finished()) await publishStep();
    if (reason === "finished" && o.archive && finished()) await archiveStep();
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
  if (!target) { console.log("usage: node scripts/night.mjs --target <name> [--run-id id] [--max-restarts-per-hour 5] [--no-publish] [--no-archive] [-- extra run.ts start args]"); return 2; }
  const max = opt("--max-restarts-per-hour");
  const ac = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => ac.abort());
  return supervise({ target, runId: opt("--run-id"), maxRestartsPerHour: max === undefined ? 5 : Number(max), extraArgs, signal: ac.signal, publish: !own.includes("--no-publish"), archive: !own.includes("--no-archive") && !own.includes("--no-publish") });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
