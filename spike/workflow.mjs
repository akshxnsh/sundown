// Omega workflow: prepare -> tirion_edit (headless Tirion, resumable) -> finish.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentWorkflowRunner, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const RUN = join(HERE, ".run");
export const SCRATCH = join(HERE, "scratch");
export const RUN_ID = "spike-1";
const EFFECTS = join(RUN, "effects.jsonl");
const SESSION = join(RUN, "tirion-session.json");
const CHECKPOINT = join(RUN, "checkpoint.json");

// Resolve tirion once to an absolute path (first existing PATH entry), else the bare name.
const TIRION = (() => {
  const names = process.platform === "win32" ? ["tirion.exe", "tirion.cmd", "tirion"] : ["tirion"];
  for (const d of (process.env.PATH ?? "").split(delimiter).filter(Boolean))
    for (const n of names) { const p = join(d, n); if (existsSync(p)) return p; }
  return "tirion";
})();

const effect = (o) => { mkdirSync(RUN, { recursive: true }); appendFileSync(EFFECTS, JSON.stringify({ ...o, ts: Date.now() }) + "\n"); };

const TASK = "Create files part1.txt to part6.txt in this folder, one at a time, each containing its own file name. Between each file run a shell command that sleeps 6 seconds. Then append the line 'beta' to target.txt. Reply done.";
const RESUME_TASK = "Continue the task above: make sure part1.txt..part6.txt all exist (each containing its own name), creating only the missing ones, and that target.txt has the line beta exactly once. Reply done.";

// Spawn tirion; write session id to disk the moment the stream_header line arrives.
function runTirion(args, onSid = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(TIRION, args, { cwd: SCRATCH, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let buf = "", sid = null;
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!sid && line) { try { const j = JSON.parse(line); if (j.type === "stream_header") sid = j.data.session_id; } catch {} }
        if (sid && !existsSync(SESSION)) { writeFileSync(SESSION, JSON.stringify({ session_id: sid })); onSid(sid); }
      }
    });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", () => resolve(sid));
  });
}

const flags = ["--prompt-permission-mode", "fail-on-ask", "--format", "jsonl", "--timeout", "600", "--cd", SCRATCH];

const prepare = tool({ name: "prepare", description: "create target.txt", inputSchema: {}, execute: () => {
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "target.txt"), "alpha\n");
  effect({ step: "prepare" });
  return { ok: true };
} });

const tirionEdit = tool({ name: "tirion_edit", description: "run tirion", inputSchema: {}, execute: async () => {
  const resumed = existsSync(SESSION);
  let sid = resumed ? JSON.parse(readFileSync(SESSION, "utf8")).session_id : null;
  if (resumed) {
    effect({ step: "tirion_edit", event: "resume", session_id: sid });
    await runTirion(["--resume", sid, "--prompt", RESUME_TASK, ...flags]);
  } else {
    sid = await runTirion(["--prompt", TASK, ...flags], (s) => effect({ step: "tirion_edit", event: "start", session_id: s }));
  }
  // Don't trust exit code / text: verify files.
  for (let n = 1; n <= 6; n++) if (!existsSync(join(SCRATCH, `part${n}.txt`))) throw new Error(`part${n}.txt missing`);
  const lines = readFileSync(join(SCRATCH, "target.txt"), "utf8").split(/\r?\n/).filter(Boolean);
  if (lines.join(",") !== "alpha,beta") throw new Error(`target.txt wrong: ${lines.join(",")}`);
  return { session_id: sid, resumed };
} });

const finish = tool({ name: "finish", description: "wrap up", inputSchema: {}, execute: () => {
  effect({ step: "finish" });
  return { summary: "done" };
} });

export const workflow = defineWorkflow({
  id: "spike-tirion",
  name: "Spike tirion",
  steps: [
    inputStep(),
    toolStep("prepare", prepare, { arguments: {} }),
    toolStep("tirion_edit", tirionEdit, { arguments: {} }),
    toolStep("finish", finish, { arguments: {} }),
    outputStep("final", { inputFrom: "nodes.finish.content" })
  ]
}).workflow;

// Atomic checkpoint saver (awaited by the runner before the next superstep).
const saver = (event) => {
  if (event.kind === "workflow.checkpointed") {
    mkdirSync(RUN, { recursive: true });
    writeFileSync(CHECKPOINT + ".tmp", JSON.stringify(event.checkpoint));
    renameSync(CHECKPOINT + ".tmp", CHECKPOINT);
  }
  if (event.kind === "workflow.step.started" || event.kind === "workflow.step.finished") {
    console.log(new Date().toISOString(), event.kind === "workflow.step.started" ? "step_start" : "step_done", event.nodeId ?? "");
  }
};

export const makeRunner = () => new AgentWorkflowRunner({ runtime: createOmega({ tools: [prepare, tirionEdit, finish] }).runtime, onEvent: saver });
export const loadCheckpoint = () => JSON.parse(readFileSync(CHECKPOINT, "utf8"));
