// Proof: start run, hard-kill mid-Tirion, resume, verify effects.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const run = join(here, ".run"), scratch = join(here, "scratch");
const win = process.platform === "win32";
const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(process.execPath, ["run.mjs", "start"], { cwd: here, stdio: "inherit", detached: !win });
const t0 = Date.now();
while (!(existsSync(join(run, "tirion-session.json")) && existsSync(join(scratch, "part2.txt")))) {
  if (child.exitCode !== null || Date.now() - t0 > 300_000) { console.log("FAIL: run ended/timed out before half-done"); process.exit(1); }
  await sleep(200);
}
console.log("--- hard kill ---");
if (win) spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"]);
else process.kill(-child.pid, "SIGKILL");
await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
await sleep(1000);

console.log("--- resume ---");
const r = spawnSync(process.execPath, ["run.mjs", "resume"], { cwd: here, stdio: "inherit" });

const effects = readFileSync(join(run, "effects.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const of = (s, e) => effects.filter((x) => x.step === s && (!e || x.event === e));
const start = of("tirion_edit", "start"), resume = of("tirion_edit", "resume");
let sessionId = null;
try { sessionId = JSON.parse(readFileSync(join(run, "tirion-session.json"), "utf8")).session_id; } catch {}
const target = existsSync(join(scratch, "target.txt")) ? readFileSync(join(scratch, "target.txt"), "utf8").split(/\r?\n/).filter(Boolean) : [];
const checks = {
  "resume exit 0": r.status === 0,
  "prepare ran once": of("prepare").length === 1,
  "tirion_edit 1 start + 1 resume": start.length === 1 && resume.length === 1,
  "same session id": !!sessionId && resume[0]?.session_id === sessionId,
  "finish ran once": of("finish").length === 1,
  "part1..6 exist": [1, 2, 3, 4, 5, 6].every((n) => existsSync(join(scratch, `part${n}.txt`))),
  "target.txt alpha,beta": target.join(",") === "alpha,beta"
};
for (const [k, v] of Object.entries(checks)) console.log(v ? "ok  " : "FAIL", k);
const pass = Object.values(checks).every(Boolean);
console.log(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
