// Runs a command (Tirion) as an Omega-supervised subagent session and records the session in a per-flag store.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  InMemorySubagentSessionStore,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import type { SubagentSessionRecord, SubagentSessionStore, SubagentSessionUpdater, TraceSink } from "@future-agi/omega-core";
import { safeFlagName } from "../validate.ts";
import { currentOmegaContext } from "./omegaContext.ts";
import { writeAtomic } from "./omega.ts";

export interface WorkerRun {
  exitCode: number | null;
  stderr: string;
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  sessionId: string;
}

const TASK_KEEP = 8000;
const OUT_KEEP = 65536;
const LIVE_TAIL = 4000;
const LIVE_EVERY_MS = 2000;

let config: { enabled: boolean; omegaDir?: string; trace?: TraceSink } = { enabled: false };
const supervisors = new Map<string, SubagentSupervisor>();
let exitHooked = false;

export function configureOmegaWorkers(o: { enabled: boolean; omegaDir?: string; trace?: TraceSink }): void {
  config = { ...o };
}

export function omegaWorkersEnabled(): boolean {
  return config.enabled;
}

function trimRecord(r: SubagentSessionRecord, keep: number): SubagentSessionRecord {
  const result = r.result ? { ...r.result, stdout: r.result.stdout.slice(-keep), stderr: r.result.stderr.slice(-keep) } : undefined;
  return { ...r, task: r.task.slice(0, TASK_KEEP), ...(result ? { result } : {}) };
}

/** Keeps stored sessions small: the task is cut to 8000 characters, stdout and stderr to their last `keepChars`. */
export class TrimmedSessionStore implements SubagentSessionStore {
  readonly updateMany?: SubagentSessionStore["updateMany"];
  private readonly inner: SubagentSessionStore;
  private readonly keepChars: number;

  constructor(inner: SubagentSessionStore, keepChars: number = OUT_KEEP) {
    this.inner = inner;
    this.keepChars = keepChars;
    const many = inner.updateMany?.bind(inner);
    if (many) this.updateMany = (updater) => many((r) => { const n = updater(r); return n && trimRecord(n, this.keepChars); });
  }

  save(record: SubagentSessionRecord): Promise<void> {
    return this.inner.save(trimRecord(record, this.keepChars));
  }

  update(id: string, updater: SubagentSessionUpdater): Promise<SubagentSessionRecord | undefined> {
    return this.inner.update(id, (r) => trimRecord(updater(r), this.keepChars));
  }

  get(id: string): Promise<SubagentSessionRecord | undefined> {
    return this.inner.get(id);
  }

  list(): Promise<readonly SubagentSessionRecord[]> {
    return this.inner.list();
  }
}

function supervisorFor(flag: string | undefined): SubagentSupervisor {
  let key = "<memory>";
  let make = (): SubagentSessionStore => new InMemorySubagentSessionStore();
  if (config.omegaDir) {
    const dir = join(config.omegaDir, "sessions");
    key = join(dir, `${flag ? safeFlagName(flag) : "_night"}.json`);
    make = () => {
      mkdirSync(dir, { recursive: true });
      return new TrimmedSessionStore(new FileSubagentSessionStore(key));
    };
  }
  let sup = supervisors.get(key);
  if (!sup) {
    sup = new SubagentSupervisor({ store: make() });
    supervisors.set(key, sup);
    if (!exitHooked) {
      exitHooked = true;
      process.once("exit", () => { for (const s of supervisors.values()) s.dispose(); });
    }
  }
  return sup;
}

/** Keeps the last text_delta characters of the streamed jsonl and writes them to live-tirion.json, at most every 2 s. */
function createLiveTail(role: string, flag: string | undefined) {
  let buf = "";
  let text = "";
  let sessionId = "";
  let lastWrite = 0;
  const startedAt = new Date().toISOString();
  const write = (ended: boolean): void => {
    if (!config.omegaDir) return;
    try {
      mkdirSync(config.omegaDir, { recursive: true });
      writeAtomic(join(config.omegaDir, "live-tirion.json"), {
        sessionId, role, ...(flag !== undefined ? { flag } : {}), startedAt, updatedAt: new Date().toISOString(), text, ...(ended ? { ended: true } : {}),
      });
    } catch { /* a failed live write is ignored */ }
  };
  const line = (l: string): void => {
    if (!l.includes('"type":"text_delta"')) return;
    try {
      const ev = JSON.parse(l) as { type?: string; data?: unknown };
      if (ev.type === "text_delta" && typeof ev.data === "string") text = (text + ev.data).slice(-LIVE_TAIL);
    } catch { /* partial or foreign line */ }
  };
  return {
    setSession(id: string): void { sessionId = id; },
    push(chunk: string): void {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
      const now = Date.now();
      if (now - lastWrite >= LIVE_EVERY_MS) { lastWrite = now; write(false); }
    },
    end(): void { write(true); },
  };
}

/** Kills a process and everything it started. Off Windows, pid must lead its own process group. */
export function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      execFileSync(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // Already gone, or the tree kill was refused: still stop the process itself.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

// Omega reports the spawned pid to a function a run command carries under this symbol.
const SPAWN_OBSERVER = Symbol.for("omega.sandbox.spawn-observer");

/**
 * Omega's abort signals only the command itself on Windows, which leaves its children running. The tree has to be
 * killed while the command is still alive, so Omega is told of the abort only after that.
 */
class TreeKillSandbox extends LocalSandbox {
  override async run(command: Parameters<LocalSandbox["run"]>[0]): ReturnType<LocalSandbox["run"]> {
    const signal = command.signal;
    if (!signal) return super.run(command);
    const inner = new AbortController();
    let pid: number | undefined;
    const stop = (): void => {
      if (pid !== undefined) killTree(pid);
      inner.abort(signal.reason);
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    try {
      const observed = { ...command, signal: inner.signal, [SPAWN_OBSERVER]: (s: { pid?: number }) => { pid = s.pid; } };
      return await super.run(observed);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

export async function runSupervisedCommand(o: {
  role: string;
  command: string;
  args: string[];
  cwd: string;
  task: string;
  timeoutMs: number;
  onStdoutChunk(chunk: string): void;
  /** Aborting it kills the command and its child processes. */
  signal?: AbortSignal;
}): Promise<WorkerRun> {
  const ctx = currentOmegaContext();
  const meta = { role: o.role, ...(ctx.flag !== undefined ? { flag: ctx.flag } : {}) };
  const profile = createShellSubagentProfile({
    id: `tirion-${o.role}`,
    name: `Tirion (${o.role})`,
    runtime: "code-agent",
    command: o.command,
    args: o.args,
    timeoutMs: o.timeoutMs,
    description: `Tirion coding agent working for Sundown's ${o.role}`,
    metadata: meta,
  });
  const parent = {
    agentId: o.role,
    ...(ctx.nightRunId !== undefined ? { runId: ctx.nightRunId } : {}),
    ...(ctx.workflowRunId !== undefined ? { workflowRunId: ctx.workflowRunId } : {}),
    ...(ctx.nodeId !== undefined ? { workflowNodeId: ctx.nodeId } : {}),
  };
  const live = createLiveTail(o.role, ctx.flag);
  const sup = supervisorFor(ctx.flag);
  try {
    const started = await sup.start({
      task: o.task || "(empty task)",
      stdin: "",
      profile,
      sandbox: new TreeKillSandbox({ mode: "local", root: o.cwd, inheritEnv: true }),
      ...(o.signal ? { signal: o.signal } : {}),
      cwd: o.cwd,
      ...(config.trace ? { trace: config.trace } : {}),
      parent,
      metadata: meta,
      onStdoutChunk: (c: string) => { o.onStdoutChunk(c); live.push(c); },
    });
    live.setSession(started.id);
    const rec = await sup.wait(started.id);
    const status = rec.status as WorkerRun["status"];
    const gone = status === "timed_out" || status === "cancelled";
    return {
      exitCode: gone ? null : (rec.result?.exitCode ?? null),
      stderr: rec.result?.stderr ?? rec.error ?? "",
      status,
      sessionId: rec.id,
    };
  } finally {
    live.end();
  }
}
