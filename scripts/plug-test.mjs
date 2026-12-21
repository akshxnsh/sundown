// Judge kit plug test: start a real Sundown run (src/cli/run.ts, SUNDOWN_FAKE=1: fake adapter + fake Tirion) over a tiny
// fixture git repo, hard-kill the process tree while the Surgeon step is running, `resume`, and check that every step's
// effect happened exactly once and the Tirion session survived. Usage: node scripts/plug-test.mjs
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

const git = (...args) => {
  const r = spawnSync(GIT_BIN, ["-c", "user.name=plug", "-c", "user.email=plug@example.com", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
};
const jsonl = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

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
const sessionFile = join(repo, ".git", "sundown", `${FLAG}.session.json`);
const readSession = () => {
  try { return JSON.parse(readFileSync(sessionFile, "utf8")).sessionId ?? null; } catch { return null; }
};

let pass = false;
try {
  const child = spawn(process.execPath, [runTs, "start", "--target", "fake", "--run-id", RUN_ID], {
    cwd: work, env: { ...baseEnv, FAKE_DELAY_MS: "120000" }, stdio: "ignore", detached: !win, windowsHide: true,
  });
  const t0 = Date.now();
  let sessionBefore = null;
  while (Date.now() - t0 < 120_000) {
    if (child.exitCode !== null) break;
    sessionBefore = readSession();
    if (sessionBefore && jsonl(callsFile).length >= 1) break; // Tirion is running inside the Surgeon step
    await sleep(100);
  }
  if (child.exitCode !== null || !sessionBefore) {
    console.log("FAIL run ended or timed out before the Surgeon step was running");
    process.exitCode = 1;
  } else {
    console.log("--- hard kill (Surgeon step running) ---");
    if (win) spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid, "SIGKILL");
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
    await sleep(1000);

    console.log("--- resume ---");
    const r = spawnSync(process.execPath, [runTs, "resume", "--run-id", RUN_ID], { cwd: work, env: baseEnv, encoding: "utf8", timeout: 120_000, windowsHide: true });

    const meta = JSON.parse(readFileSync(join(work, "runs", "crew", RUN_ID, "meta.json"), "utf8"));
    const events = jsonl(join(work, "runs", meta.logPath));
    const effects = jsonl(effectsFile);
    const times = (step) => effects.filter((e) => e.step === step).length;
    const stepDone = (step) => events.filter((e) => e.agent === "system" && e.event === "step_done" && e.data?.step === step).length;
    const resumeEvent = events.find((e) => e.agent === "system" && e.event === "resume");
    const surgeonResume = events.find((e) => e.agent === "surgeon" && e.event === "resume");
    const calls = jsonl(callsFile);
    const resumeFlag = calls.map((a) => a[a.indexOf("--resume") + 1]);
    const commits = Number(git("rev-list", "--count", `main..sundown/${FLAG}`).trim());
    const flagsOnBranch = git("show", `sundown/${FLAG}:flags.txt`).trim();

    const checks = {
      "resume exit 0": r.status === 0,
      "scout effect once": times("scout") === 1 && stepDone("scout") === 1,
      "surgeon effect once (killed attempt left none, resume added one)": times("surgeon") === 1 && stepDone("surgeon") === 1,
      "surgeon made exactly one commit": commits === 1 && flagsOnBranch === "flag removed",
      "court effect once": times("court") === 1 && (stepDone("court") === 1 || stepDone("courtVerdict") === 1),
      "report effect once": times("report") === 1 && stepDone("report") === 1,
      "resume event lists the skipped steps": Array.isArray(resumeEvent?.data?.skipped) && resumeEvent.data.skipped.join(",") === "scout" && resumeEvent.data.resumedAt === "surgeon",
      "Tirion called twice (killed run + resumed run)": calls.length === 2 && calls[1].includes("--resume"),
      "Tirion session id after resume equals the one before the kill": !!sessionBefore && surgeonResume?.data?.sessionId === sessionBefore && resumeFlag[1] === sessionBefore && readSession() === sessionBefore,
      "run summary written": events.some((e) => e.event === "run_summary"),
    };
    for (const [k, v] of Object.entries(checks)) console.log(v ? "ok  " : "FAIL", k);
    pass = Object.values(checks).every(Boolean);
    if (pass) {
      let tirionWorker = false;
      try { tirionWorker = JSON.parse(readFileSync(omegaDst, "utf8"))?.tirionWorker === true; } catch { /* no switches file */ }
      const off = process.env.SUNDOWN_OMEGA_OFF === "1";
      if (tirionWorker && !off) {
        let stored = false;
        try { stored = readdirSync(join(work, "runs", "crew", RUN_ID, "omega", "sessions")).some((f) => f.endsWith(".json")); } catch { /* dir missing */ }
        console.log(stored ? "ok  " : "FAIL", "Omega worker sessions stored");
        pass = stored;
      }
    }
    if (!pass && r.stdout) console.log(`resume output: ${r.stdout.trim().slice(0, 500)} ${(r.stderr ?? "").trim().slice(0, 500)}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
