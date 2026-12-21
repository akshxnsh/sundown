// Judge kit plug test: start a real Sundown run (src/cli/run.ts, SUNDOWN_FAKE=1: fake adapter + fake Tirion) over a tiny
// fixture git repo, hard-kill the process tree mid-step, `resume`, and check that no finished step ran again, the final
// outcome equals an unkilled run's and the Omega run store has a resumed record.
// Usage: node scripts/plug-test.mjs [--kill-at <point>]
//   no --kill-at: kill while the fake Tirion runs inside the Surgeon step (the original check, with its extra assertions).
//   points: examine-001 scout surgeon courtCheck testMedic courtVerdict surgeon@2 report (SUNDOWN_FAKE_HOLD in src/cli/run.ts holds there).
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_BIN } from "../src/tools/bins.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runTs = join(root, "src", "cli", "run.ts");
const win = process.platform === "win32";
const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FLAG = "fake_flag";
const RUN_ID = "plug-test";

/** Kill points: the step whose n-th step_start triggers the kill, and the switch that makes the step exist. */
const POINTS = {
  "examine-001": { step: "examine-001", needs: "scoutGraph" },
  scout: { step: "scout", needs: "courtGraph" },
  surgeon: { step: "surgeon" },
  courtCheck: { step: "courtCheck", needs: "courtGraph" },
  testMedic: { step: "testMedic", needs: "courtGraph" },
  courtVerdict: { step: "courtVerdict", needs: "courtGraph" },
  "surgeon@2": { step: "surgeon", nth: 2, needs: "courtGraph", sendBack: true },
  report: { step: "report" },
};
const LOOP_STEPS = new Set(["surgeon", "courtCheck", "testMedic", "courtVerdict"]);

const argAt = process.argv.indexOf("--kill-at");
const killAt = argAt >= 0 ? process.argv[argAt + 1] : undefined;
const point = killAt === undefined ? undefined : POINTS[killAt];
if (killAt !== undefined && !point) {
  console.log(`FAIL unknown kill point ${JSON.stringify(killAt)}; known: ${Object.keys(POINTS).join(", ")}`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "sundown-plug-"));
const repo = join(tmp, "repo");
const work = join(tmp, "work"); // cwd of the run: runs/ is created here
mkdirSync(work);
// loadOmegaSwitches() reads sundown.omega.json from the cwd: give the run the repo's switches.
const omegaSrc = join(root, "sundown.omega.json");
const omegaDst = join(work, "sundown.omega.json");
if (existsSync(omegaSrc)) copyFileSync(omegaSrc, omegaDst);
const effectsFile = join(tmp, "effects.jsonl");
const callsFile = join(tmp, "tirion-calls.jsonl");

/** The switches the run really uses (SUNDOWN_OMEGA_OFF=1 turns all off). */
function effectiveSwitches() {
  if (process.env.SUNDOWN_OMEGA_OFF === "1") return {};
  try { return JSON.parse(readFileSync(omegaDst, "utf8")); } catch { return {}; }
}
const switches = effectiveSwitches();

if (point?.needs && switches[point.needs] !== true) {
  console.log(`SKIP ${killAt}: needs the ${point.needs} switch, which is off`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

const git = (...args) => {
  const r = spawnSync(GIT_BIN, ["-c", "user.name=plug", "-c", "user.email=plug@example.com", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
};
const jsonl = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** All log events of the run so far (none until meta.json and the log exist). */
function runEvents() {
  try {
    const meta = readJson(join(work, "runs", "crew", RUN_ID, "meta.json"));
    return jsonl(join(work, "runs", meta.logPath));
  } catch { return []; }
}
const stepEvents = (events, kind) => events.filter((e) => e.agent === "system" && e.event === kind && typeof e.data?.step === "string");
const countBy = (events) => events.reduce((m, e) => m.set(e.data.step, (m.get(e.data.step) ?? 0) + 1), new Map());

spawnSync(GIT_BIN, ["init", "-q", "-b", "main", repo], { windowsHide: true });
writeFileSync(join(repo, "flags.txt"), `${FLAG}=on\n`);
git("add", "-A");
git("commit", "-q", "-m", "fixture");

const baseEnv = {
  ...process.env,
  SUNDOWN_FAKE: "1",
  SUNDOWN_FAKE_REPO: repo,
  SUNDOWN_FAKE_EFFECTS: effectsFile,
  FAKE_EDIT_FILE: "flags.txt",
  FAKE_CALLS: callsFile,
};
delete baseEnv.SUNDOWN_FAKE_HOLD;
const sessionFile = join(repo, ".git", "sundown", `${FLAG}.session.json`);
const readSession = () => {
  try { return JSON.parse(readFileSync(sessionFile, "utf8")).sessionId ?? null; } catch { return null; }
};

/** Environment of the first process: the legacy kill point slows Tirion down, a named point holds inside its step. */
function startEnv() {
  if (!point) return { ...baseEnv, FAKE_DELAY_MS: "120000" };
  return { ...baseEnv, SUNDOWN_FAKE_HOLD: killAt, ...(point.sendBack ? { SUNDOWN_FAKE_SENDBACK: "1" } : {}) };
}

/** Waits until the kill point is reached; returns the Tirion session id for the legacy point, true for a named point, null on failure. */
async function waitForKillPoint(child) {
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000 && child.exitCode === null) {
    if (point) {
      if ((countBy(stepEvents(runEvents(), "step_start")).get(point.step) ?? 0) >= (point.nth ?? 1)) return true;
    } else {
      const session = readSession();
      if (session && jsonl(callsFile).length >= 1) return session; // Tirion is running inside the Surgeon step
    }
    await sleep(100);
  }
  return null;
}

async function hardKill(child) {
  if (win) spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else process.kill(-child.pid, "SIGKILL");
  await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
  await sleep(1000);
}

/** Checks that hold at every kill point. */
function commonChecks(r, before) {
  const events = runEvents();
  const expected = (step) => (point?.sendBack && LOOP_STEPS.has(step) ? 2 : 1);
  const done = countBy(stepEvents(events, "step_done"));
  const startsAfter = countBy(stepEvents(events.slice(before.eventCount), "step_start"));
  const counts = r.status === 0 ? lastJson(r.stdout) : {};
  const stored = runStoreResumed();
  return {
    "resume exit 0": r.status === 0,
    "no finished step started again": [...startsAfter].every(([s, n]) => n <= expected(s) - (before.done.get(s) ?? 0)),
    "every step finished the expected number of times": [...done].every(([s, n]) => n === expected(s)) && done.has("report"),
    "outcome equals an unkilled run (ready 1, failed 0)": counts.ready === 1 && counts.failed === 0 && counts.send_backs === (point?.sendBack ? 1 : 0),
    "run summary written": events.some((e) => e.event === "run_summary"),
    ...(stored === undefined ? {} : { "Omega run store has a resumed: true record": stored }),
  };
}

function lastJson(out) {
  const line = (out ?? "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
  try { return JSON.parse(line ?? "{}"); } catch { return {}; }
}

/** undefined when the run store is off; else whether its file holds a record with metadata.resumed true. */
function runStoreResumed() {
  if (switches.runStore !== true) return undefined;
  try {
    return /"resumed"\s*:\s*true/.test(readFileSync(join(work, "runs", "crew", RUN_ID, "omega", "workflow-runs.json"), "utf8"));
  } catch { return false; }
}

/** The original checks of the default kill point (Surgeon step with Tirion running). */
function legacyChecks(r, sessionBefore) {
  const events = runEvents();
  const effects = jsonl(effectsFile);
  const times = (step) => effects.filter((e) => e.step === step).length;
  const stepDone = (step) => events.filter((e) => e.agent === "system" && e.event === "step_done" && e.data?.step === step).length;
  const resumeEvent = events.find((e) => e.agent === "system" && e.event === "resume");
  const surgeonResume = events.find((e) => e.agent === "surgeon" && e.event === "resume");
  const calls = jsonl(callsFile);
  const resumeFlag = calls.map((a) => a[a.indexOf("--resume") + 1]);
  const commits = Number(git("rev-list", "--count", `main..sundown/${FLAG}`).trim());
  const flagsOnBranch = git("show", `sundown/${FLAG}:flags.txt`).trim();
  return {
    "scout effect once": times("scout") === 1 && stepDone("scout") === 1,
    "surgeon effect once (killed attempt left none, resume added one)": times("surgeon") === 1 && stepDone("surgeon") === 1,
    "surgeon made exactly one commit": commits === 1 && flagsOnBranch === "flag removed",
    "court effect once": times("court") === 1 && (stepDone("court") === 1 || stepDone("courtVerdict") === 1),
    "report effect once": times("report") === 1 && stepDone("report") === 1,
    "resume event lists the skipped steps": Array.isArray(resumeEvent?.data?.skipped) && resumeEvent.data.skipped.join(",") === "scout" && resumeEvent.data.resumedAt === "surgeon",
    "Tirion called twice (killed run + resumed run)": calls.length === 2 && calls[1].includes("--resume"),
    "Tirion session id after resume equals the one before the kill": !!sessionBefore && surgeonResume?.data?.sessionId === sessionBefore && resumeFlag[1] === sessionBefore && readSession() === sessionBefore,
  };
}

function omegaSessionsStored() {
  if (switches.tirionWorker !== true) return undefined;
  try { return readdirSync(join(work, "runs", "crew", RUN_ID, "omega", "sessions")).some((f) => f.endsWith(".json")); } catch { return false; }
}

async function main() {
  const child = spawn(process.execPath, [runTs, "start", "--target", "fake", "--run-id", RUN_ID], {
    cwd: work, env: startEnv(), stdio: "ignore", detached: !win, windowsHide: true,
  });
  const reached = await waitForKillPoint(child);
  if (!reached) {
    if (child.exitCode === null) await hardKill(child);
    console.log(`FAIL run ended or timed out before ${killAt ?? "the Surgeon step"} was running`);
    return false;
  }
  console.log(`--- hard kill (${killAt ?? "Surgeon step running"}) ---`);
  const before = { eventCount: runEvents().length, done: countBy(stepEvents(runEvents(), "step_done")) };
  await hardKill(child);

  console.log("--- resume ---");
  const r = spawnSync(process.execPath, [runTs, "resume", "--run-id", RUN_ID], { cwd: work, env: baseEnv, encoding: "utf8", timeout: 120_000, windowsHide: true });
  const checks = { ...commonChecks(r, before), ...(point ? {} : legacyChecks(r, reached)) };
  for (const [k, v] of Object.entries(checks)) console.log(v ? "ok  " : "FAIL", k);
  let pass = Object.values(checks).every(Boolean);
  if (pass && !point) {
    const stored = omegaSessionsStored();
    if (stored !== undefined) {
      console.log(stored ? "ok  " : "FAIL", "Omega worker sessions stored");
      pass = stored;
    }
  }
  if (!pass && r.stdout) console.log(`resume output: ${r.stdout.trim().slice(0, 500)} ${(r.stderr ?? "").trim().slice(0, 500)}`);
  return pass;
}

let pass = false;
try {
  pass = await main();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
