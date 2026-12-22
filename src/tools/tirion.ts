// Runs Tirion headless as a child process, with retry-by-resume on failure.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LogEvent } from "../types.ts";
import { safeSessionId } from "../validate.ts";
import { LimitError, isLimitError } from "../crew/pacing.ts";
import { killTree, omegaWorkersEnabled, runSupervisedCommand } from "../crew/omegaWorkers.ts";
import { stepSignal, throwIfStopped } from "../crew/stepAbort.ts";

const LIMIT_EXTRA_RE = /hit your limit|resets? (at )?\d|usage limit|5-hour limit|weekly limit/i;
const STDERR_KEEP = 2048;
// A successful run is limited only when its whole reply is a short Claude limit message.
const LIMIT_REPLY_RE = /^(you['’]ve hit your ((session|weekly|usage) )?limit|claude usage limit reached|(5-hour|weekly) limit reached)\b/i;
const LIMIT_REPLY_MAX = 300;
// Events showing the model did something else; only these end a run of text_delta chunks.
const TEXT_RUN_END = new Set(["tool_call_started", "tool_call_completed", "started"]);

/** First line of the text that looks like a usage-limit message, if any. */
function findLimitLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (isLimitError(line) || LIMIT_EXTRA_RE.test(line)) return line.trim().slice(0, 300);
  }
  return undefined;
}

/** The reply of a successful run, on one line, if all of it is a Claude limit message. */
function findLimitReply(finalText: string): string | undefined {
  const text = finalText.trim();
  if (text.length > LIMIT_REPLY_MAX || !LIMIT_REPLY_RE.test(text)) return undefined;
  return text.replace(/\s*[\r\n]+\s*/g, " "); // keeps a reset time stated on a later line
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Reads "resets 3pm" or "resets Dec 19, 3:00 PM" style text (local time); undefined if unsure. */
export function parseResetAt(text: string, now: Date): Date | undefined {
  const m = /resets?\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b/i.exec(text);
  if (!m) return undefined;
  let hour = Number(m[3]);
  const minute = m[4] === undefined ? 0 : Number(m[4]);
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  hour = (hour % 12) + (m[5]!.toLowerCase() === "pm" ? 12 : 0);
  if (m[1] !== undefined) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    const day = Number(m[2]);
    if (month < 0 || day < 1 || day > 31) return undefined;
    let d = new Date(now.getFullYear(), month, day, hour, minute, 0, 0);
    if (d.getMonth() !== month) return undefined;
    if (d.getTime() <= now.getTime()) d = new Date(now.getFullYear() + 1, month, day, hour, minute, 0, 0);
    return d;
  }
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

/** Build a LimitError from a limited result, with the reset time when the text states one. */
export function limitErrorFrom(result: Pick<TirionResult, "limitLine">, now: Date = new Date()): LimitError {
  const line = result.limitLine ?? "";
  return new LimitError(line ? `usage limit hit: ${line}` : "usage limit hit", parseResetAt(line, now));
}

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
  limited: boolean; // usage limit hit (failed run: final text or stderr; successful run: the reply itself); callers must pause, not retry
  limitLine?: string; // the matched line
  stderrTail: string; // last 2 KB of stderr
  ok: boolean; // exit 0 and run_outcome completed; callers must still verify by diff/tests
}

interface Attempt {
  exitCode: number | null;
  sessionId?: string;
  finalText: string;
  outcomeStatus?: string;
  stderrTail: string;
}

/** Reject empty, option-like or NUL-containing working directories. */
function safeCwd(dir: string): string {
  if (typeof dir !== "string" || dir === "" || dir.startsWith("-") || dir.includes("\0")) throw new Error("invalid working directory");
  return resolve(dir);
}

/** Line-splits streamed jsonl stdout and folds the events into `out` (shared by the direct and worker paths). */
export function createJsonlParser(out: Attempt, o: Pick<TirionOpts, "onSessionId">): { push(chunk: string): void; end(): void } {
  let buf = "";
  let firstLine = true;
  let run = ""; // current run of text_delta chunks (one reply)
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
    if (TEXT_RUN_END.has(ev?.type)) inText = false;
    if (ev?.type === "run_outcome") {
      const s = ev.data?.outcome?.status;
      if (typeof s === "string") out.outcomeStatus = s;
    }
  };
  return {
    push(chunk: string) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      if (buf) handle(buf);
      buf = "";
    },
  };
}

function buildArgs(o: TirionOpts, promptFile: string, resumeId: string | undefined, timeoutSec: number): string[] {
  const args = [
    ...(o.binArgs ?? []),
    "--prompt", `@${promptFile}`,
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "jsonl",
    "--timeout", String(timeoutSec),
  ];
  if (resumeId) args.push("--resume", safeSessionId(resumeId));
  return args;
}

function writePrompt(prompt: string): { dir: string; promptFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "tirion-prompt-"));
  const promptFile = join(dir, "prompt.txt");
  writeFileSync(promptFile, prompt); // @file avoids Windows quoting problems
  return { dir, promptFile };
}

/** One Tirion invocation: supervised by Omega when the worker switch is on, else spawned directly. */
function runOnce(o: TirionOpts, prompt: string, resumeId: string | undefined, timeoutSec: number): Promise<Attempt> {
  return omegaWorkersEnabled() ? runOnceWorker(o, prompt, resumeId, timeoutSec) : runOnceDirect(o, prompt, resumeId, timeoutSec);
}

async function runOnceWorker(o: TirionOpts, prompt: string, resumeId: string | undefined, timeoutSec: number): Promise<Attempt> {
  const { dir, promptFile } = writePrompt(prompt);
  try {
    const args = buildArgs(o, promptFile, resumeId, timeoutSec);
    const out: Attempt = { exitCode: null, sessionId: resumeId, finalText: "", stderrTail: "" };
    const parser = createJsonlParser(out, o);
    const run = await runSupervisedCommand({
      role: o.agent ?? "system",
      command: o.bin ?? process.env.TIRION_BIN ?? "tirion",
      args,
      cwd: safeCwd(o.cwd),
      task: prompt,
      timeoutMs: timeoutSec * 1000 + 10_000,
      onStdoutChunk: (chunk) => parser.push(chunk),
      signal: stepSignal(),
    });
    parser.end();
    out.exitCode = run.exitCode;
    out.stderrTail = run.stderr.slice(-STDERR_KEEP);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Spawn one Tirion invocation and parse its jsonl stdout. */
function runOnceDirect(o: TirionOpts, prompt: string, resumeId: string | undefined, timeoutSec: number): Promise<Attempt> {
  const { dir, promptFile } = writePrompt(prompt);
  const bin = o.bin ?? process.env.TIRION_BIN ?? "tirion";
  const cwd = safeCwd(o.cwd);
  const args = buildArgs(o, promptFile, resumeId, timeoutSec);

  return new Promise((resolve) => {
    const out: Attempt = { exitCode: null, sessionId: resumeId, finalText: "", stderrTail: "" };
    const parser = createJsonlParser(out, o);

    // Its own process group off Windows, so the whole tree can be killed.
    const child = spawn(bin, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    const kill = () => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) killTree(child.pid);
    };
    const signal = stepSignal();
    signal?.addEventListener("abort", kill, { once: true });
    const killer = setTimeout(kill, timeoutSec * 1000 + 10_000);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      signal?.removeEventListener("abort", kill);
      parser.end();
      rmSync(dir, { recursive: true, force: true });
      out.exitCode = code;
      resolve(out);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => parser.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      out.stderrTail = (out.stderrTail + chunk).slice(-STDERR_KEEP);
    });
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
  let limited: string | undefined;
  for (;;) {
    throwIfStopped();
    attempts++;
    last = await runOnce(opts, prompt, sessionId, timeoutSec);
    throwIfStopped(); // no retry, and the caller never reaches its git commands
    sessionId = last.sessionId ?? sessionId;
    const failed = last.exitCode !== 0 || last.outcomeStatus !== "completed";
    // On success the reply may merely talk about limits, and stderr is noise.
    const limitLine = failed ? (findLimitLine(last.finalText) ?? findLimitLine(last.stderrTail)) : findLimitReply(last.finalText);
    if (limitLine) {
      limited = limitLine;
      opts.log?.write({ ...base, event: "tirion_limited", data: { line: limitLine, attempt: attempts } });
      break;
    }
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
    limited: limited !== undefined,
    ...(limited !== undefined ? { limitLine: limited } : {}),
    stderrTail: last.stderrTail,
    ok: limited === undefined && last.exitCode === 0 && last.outcomeStatus === "completed",
  };
  opts.log?.write({
    ...base,
    event: "tirion_reply",
    data: { exitCode: result.exitCode, sessionId, finalText: result.finalText, durationMs: Date.now() - started, attempts, outcomeStatus: result.outcomeStatus },
  });
  return result;
}
