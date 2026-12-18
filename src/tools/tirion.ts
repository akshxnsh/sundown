// Runs Tirion headless as a child process, with retry-by-resume on failure.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LogEvent } from "../types.ts";
import { safeSessionId } from "../validate.ts";

export interface TirionOpts {
  prompt: string;
  cwd: string;
  timeoutSec?: number; // default 600
  resumeSessionId?: string;
  bin?: string; // default process.env.TIRION_BIN ?? "tirion"
  binArgs?: string[]; // prepended to args (e.g. a script path when bin is node)
  onSessionId?: (id: string) => void; // called as soon as the header is seen
  log?: { write: (e: any) => unknown };
  agent?: LogEvent["agent"];
  flag?: string;
  maxRetries?: number; // default 2
}

export interface TirionResult {
  sessionId: string | undefined;
  exitCode: number | null;
  finalText: string;
  attempts: number;
  outcomeStatus: string | undefined; // run_outcome status, undefined if none seen
  ok: boolean; // exit 0 and run_outcome completed; callers must still verify by diff/tests
}

interface Attempt {
  exitCode: number | null;
  sessionId?: string;
  finalText: string;
  outcomeStatus?: string;
}

/** Reject empty, option-like or NUL-containing working directories. */
function safeCwd(dir: string): string {
  if (typeof dir !== "string" || dir === "" || dir.startsWith("-") || dir.includes("\0")) throw new Error("invalid working directory");
  return resolve(dir);
}

/** Spawn one Tirion invocation and parse its jsonl stdout. */
function runOnce(o: TirionOpts, prompt: string, resumeId: string | undefined, timeoutSec: number): Promise<Attempt> {
  const dir = mkdtempSync(join(tmpdir(), "tirion-prompt-"));
  const promptFile = join(dir, "prompt.txt");
  writeFileSync(promptFile, prompt); // @file avoids Windows quoting problems
  const bin = o.bin ?? process.env.TIRION_BIN ?? "tirion";
  const cwd = safeCwd(o.cwd);
  const args = [
    ...(o.binArgs ?? []),
    "--prompt", `@${promptFile}`,
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "jsonl",
    "--timeout", String(timeoutSec),
    "--cd", cwd,
  ];
  if (resumeId) args.push("--resume", safeSessionId(resumeId));

  return new Promise((resolve) => {
    const out: Attempt = { exitCode: null, sessionId: resumeId, finalText: "" };
    let buf = "";
    let firstLine = true;
    let run = ""; // current contiguous run of text_delta chunks
    let inText = false;
    const handle = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (firstLine) {
        firstLine = false;
        if (ev?.type === "stream_header" && typeof ev.data?.session_id === "string") {
          out.sessionId = ev.data.session_id;
          o.onSessionId?.(out.sessionId!);
          return;
        }
      }
      if (ev?.type === "text_delta" && typeof ev.data === "string") {
        run = inText ? run + ev.data : ev.data;
        inText = true;
        out.finalText = run.trim();
        return;
      }
      inText = false;
      if (ev?.type === "run_outcome") {
        const s = ev.data?.outcome?.status;
        if (typeof s === "string") out.outcomeStatus = s;
      }
    };

    const child = spawn(bin, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutSec * 1000 + 10_000);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      if (buf) handle(buf);
      rmSync(dir, { recursive: true, force: true });
      out.exitCode = code;
      resolve(out);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.resume();
    child.on("error", () => finish(-1)); // e.g. binary not found
    child.on("close", (code) => finish(code));
  });
}

export async function runTirion(opts: TirionOpts): Promise<TirionResult> {
  const timeoutSec = opts.timeoutSec ?? 600;
  const maxRetries = opts.maxRetries ?? 2;
  const agent = opts.agent ?? "system";
  const base = { agent, ...(opts.flag ? { flag: opts.flag } : {}) };
  const started = Date.now();

  opts.log?.write({ ...base, event: "tirion_prompt", data: { prompt: opts.prompt, cwd: opts.cwd, resumeSessionId: opts.resumeSessionId ?? null } });

  let sessionId = opts.resumeSessionId;
  let prompt = opts.prompt;
  let attempts = 0;
  let last: Attempt;
  for (;;) {
    attempts++;
    last = await runOnce(opts, prompt, sessionId, timeoutSec);
    sessionId = last.sessionId ?? sessionId;
    const failed = last.exitCode !== 0 || last.outcomeStatus !== "completed";
    if (!failed || !sessionId || attempts > maxRetries) break;
    opts.log?.write({ ...base, event: "tirion_retry", data: { attempt: attempts + 1, sessionId, exitCode: last.exitCode } });
    prompt = "Continue the task. Reply when done.";
  }

  const result: TirionResult = {
    sessionId,
    exitCode: last.exitCode,
    finalText: last.finalText,
    attempts,
    outcomeStatus: last.outcomeStatus,
    ok: last.exitCode === 0 && last.outcomeStatus === "completed",
  };
  opts.log?.write({
    ...base,
    event: "tirion_reply",
    data: { exitCode: result.exitCode, sessionId, finalText: result.finalText, durationMs: Date.now() - started, attempts, outcomeStatus: result.outcomeStatus },
  });
  return result;
}
