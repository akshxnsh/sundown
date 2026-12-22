// Read-only live view of a run:
//   node src/cli/watch.ts [--run-id id] [--port 4400] [--runs-dir runs]
// Serves on 127.0.0.1 only; reads logs and omega files, never writes to disk.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { loadOmegaSwitches } from "../crew/omegaConfig.ts";
import type { LogEvent } from "../types.ts";
import { resolveInside, safeFlagName, safeSessionId } from "../validate.ts";
import { reduceEvents, type WatchState } from "../watch/state.ts";

const PAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "watch", "page.html");

export interface WatchOptions {
  runsDir: string;
  runId?: string;
  port: number;
  now?: () => Date;
  /** Adds a `view` (live/idle) object to /api/state and honours ?since=. Off: behaves as before. */
  liveView?: boolean;
  /** A signal older than this is stale (default 15 minutes). */
  staleMs?: number;
  /** Liveness check for the supervisor's pid (default: process.kill(pid, 0)). */
  pidAlive?: (pid: number) => boolean;
}

export const STALE_MS = 15 * 60 * 1000;

// Mirrors the default pages URL in src/cli/publish.ts.
const DEFAULT_PAGES_URL = "https://akshxnsh.github.io/sundown/";
const RUN_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface WatchView {
  live: boolean;
  idle: boolean;
  runId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  liveReason: string | null;
  /** Absent on the empty (no run) view. */
  workerDown?: boolean;
  restart?: { attempt: number | null; backoffSec: number | null; at: string } | null;
  /** Set only on a served run's view for a valid ?since=: true when that reset hides the run otherwise served. Absent on the empty view. */
  hiddenByReset?: boolean;
}

export interface WatchServer {
  server: Server;
  port: number;
  close(): Promise<void>;
}

type Obj = Record<string, unknown>;

interface Tail {
  runId: string;
  logFile: string;
  offset: number;
  events: LogEvent[];
}

function asObj(v: unknown): Obj | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;
}

function inside(root: string, ...parts: string[]): string {
  return resolveInside(root, join(root, ...parts));
}

function readJson(root: string, p: string): unknown {
  try {
    return JSON.parse(readFileSync(resolveInside(root, p), "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function mtimeOf(root: string, p: string): number {
  try {
    return statSync(resolveInside(root, p)).mtimeMs;
  } catch {
    return -1;
  }
}

/** First event's ts of a run's log, else the meta.json birth/mtime. */
function runStartMs(runsDir: string, id: string): number {
  const metaFile = inside(runsDir, "crew", id, "meta.json");
  try {
    const meta = asObj(readJson(runsDir, metaFile));
    if (typeof meta?.logPath === "string") {
      const log = inside(runsDir, meta.logPath);
      const size = existsSync(log) ? statSync(log).size : 0;
      const head = size > 0 ? readChunk(runsDir, log, 0, Math.min(size, 8192)).toString("utf8").split("\n")[0] ?? "" : "";
      const ts = Date.parse(String(asObj(JSON.parse(head))?.ts));
      if (!Number.isNaN(ts)) return ts;
    }
  } catch {
    // fall through to meta.json times
  }
  const st = statSync(resolveInside(runsDir, metaFile));
  return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
}

function startedOk(runsDir: string, id: string, sinceMs?: number): boolean {
  return sinceMs === undefined || runStartMs(runsDir, id) >= sinceMs;
}

function pickRun(runsDir: string, wanted?: string, sinceMs?: number): string | undefined {
  const crew = inside(runsDir, "crew");
  if (wanted) return mtimeOf(runsDir, join(crew, safeSessionId(wanted), "meta.json")) >= 0 && startedOk(runsDir, wanted, sinceMs) ? wanted : undefined;
  let best: { id: string; t: number } | undefined;
  for (const d of existsSync(crew) ? readdirSync(crew) : []) {
    try {
      safeSessionId(d);
    } catch {
      continue;
    }
    const t = mtimeOf(runsDir, join(crew, d, "meta.json"));
    if (t >= 0 && (!best || t > best.t) && startedOk(runsDir, d, sinceMs)) best = { id: d, t };
  }
  return best?.id;
}

function parseLines(text: string, into: LogEvent[]): void {
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const o = asObj(JSON.parse(line));
      if (o && typeof o.event === "string") into.push(o as unknown as LogEvent);
    } catch {
      // skip bad JSON lines
    }
  }
}

function readChunk(root: string, file: string, from: number, size: number): Buffer {
  const fd = openSync(resolveInside(root, file), "r");
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    return buf;
  } finally {
    closeSync(fd);
  }
}

function advance(root: string, t: Tail): void {
  const file = resolveInside(root, t.logFile);
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  if (size < t.offset) {
    t.offset = 0;
    t.events = [];
  }
  if (size === t.offset) return;
  const buf = readChunk(root, file, t.offset, size);
  const end = buf.lastIndexOf(10);
  if (end < 0) return;
  parseLines(buf.subarray(0, end).toString("utf8"), t.events);
  t.offset += end + 1;
}

function openTail(runsDir: string, runId: string): Tail | undefined {
  const id = safeSessionId(runId);
  const meta = asObj(readJson(runsDir, join(runsDir, "crew", id, "meta.json")));
  if (typeof meta?.logPath !== "string") return undefined;
  try {
    return { runId: id, logFile: inside(runsDir, meta.logPath), offset: 0, events: [] };
  } catch {
    return undefined;
  }
}

interface OmegaRunRow {
  id: string;
  workflowId: string | null;
  status: string;
  flag: string | null;
  steps: number;
}

async function omegaRuns(runsDir: string, runId: string): Promise<OmegaRunRow[]> {
  try {
    const file = inside(runsDir, "crew", safeSessionId(runId), "omega", "workflow-runs.json");
    if (!existsSync(file)) return [];
    const list = await new FileWorkflowRunStore(file).list();
    return list.map((r) => {
      const rec = r as unknown as Obj;
      const input = asObj(asObj(rec.input)?.input);
      const run = asObj(rec.run);
      const steps = Array.isArray(run?.steps) ? run.steps.length : 0;
      const flag = input?.flag;
      return {
        id: String(rec.id),
        workflowId: typeof rec.workflowId === "string" ? rec.workflowId : null,
        status: String(rec.status),
        flag: typeof flag === "string" ? flag : null,
        steps,
      };
    });
  } catch {
    return [];
  }
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The Court loop's back edge (courtVerdict -> surgeon) as the checkpoint records it. */
const BACK_EDGE = "courtverdict-surgeon";

function checkpointOf(runsDir: string, runId: string, flagRun: string): Obj | undefined {
  // Flag runs live at flags/<flagRun>/<flagRun>/ (the run store dir, then the run's own dir).
  return asObj(readJson(runsDir, join(runsDir, "crew", safeSessionId(runId), "flags", safeSessionId(flagRun), safeSessionId(flagRun), "checkpoint.json")));
}

function graphFor(runsDir: string, runId: string, state: WatchState, runs: OmegaRunRow[]): unknown {
  try {
    const flag = state.current?.flag ?? state.graphFlag;
    if (!flag) return null;
    const repo = state.current?.flag ? state.current.repo : state.graphRepo;
    const name = safeFlagName(flag);
    // A retry pass runs the flag again as a fresh Omega run; show that one when it exists.
    const ids = [`run-flag-${name}-retry1`, `run-flag-${name}`];
    const omegaRunId = ids.find((id) => checkpointOf(runsDir, runId, id) !== undefined);
    if (!omegaRunId) return null;
    const cp = checkpointOf(runsDir, runId, omegaRunId);
    const loops = asObj(asObj(cp?.state)?.loops);
    const back = asObj(loops?.[BACK_EDGE]);
    const pass = typeof back?.pass === "number" ? back.pass : null;
    const f = state.flags.find((x) => x.flag === flag && (!repo || x.repo === repo));
    const wf = runs.filter((r) => r.workflowId === `sundown-${omegaRunId}`).pop();
    return {
      flag,
      ...(repo ? { repo } : {}),
      omegaRunId,
      workflowRunId: wf?.id ?? null,
      completedNodeIds: strList(cp?.completedNodeIds),
      nextNodeIds: strList(cp?.nextNodeIds ?? cp?.scheduledNodeIds),
      loopPass: pass,
      maxPasses: typeof back?.maxPasses === "number" ? back.maxPasses : null,
      sendBacks: Math.max(f?.sendBacks ?? 0, pass !== null ? pass - 1 : 0),
      sentBackNow: f?.sentBackNow === true,
    };
  } catch {
    return null;
  }
}

function tirionLive(runsDir: string, runId: string): unknown {
  const o = asObj(readJson(runsDir, join(runsDir, "crew", safeSessionId(runId), "omega", "live-tirion.json")));
  return o && !o.ended ? o : null;
}

const EMPTY_VIEW: WatchView = { live: false, idle: true, runId: null, startedAt: null, finishedAt: null, liveReason: null };

function ageText(ageMs: number): string {
  return `${Math.max(0, Math.floor(ageMs / 60000))}m ago`;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when crew/<run>/night.lock names a live supervisor pid. */
function supervisorAlive(opts: WatchOptions, runsDir: string, runId: string): boolean {
  const lock = asObj(readJson(runsDir, join(runsDir, "crew", safeSessionId(runId), "night.lock")));
  const pid = lock?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  return (opts.pidAlive ?? defaultPidAlive)(pid);
}

/** The last supervisor_restart when it is newer than every non-supervisor event (worker died, backoff running). */
function pendingRestart(events: LogEvent[]): WatchView["restart"] {
  let idx = -1;
  let lastOther = -1;
  events.forEach((e, i) => {
    if (e.event === "supervisor_restart") idx = i;
    else if (!e.event.startsWith("supervisor_")) lastOther = i;
  });
  if (idx < 0 || idx < lastOther) return null;
  const d = asObj(events[idx]?.data);
  return {
    attempt: typeof d?.attempt === "number" ? d.attempt : null,
    backoffSec: typeof d?.backoffSec === "number" ? d.backoffSec : null,
    at: String(events[idx]?.ts),
  };
}

/** Why the run is live (a fresh signal on a run that has not ended), or null. */
function liveReason(opts: WatchOptions, runsDir: string, runId: string, logMtime: number, runs: OmegaRunRow[], state: WatchState): string | null {
  if (state.ended) return null;
  const now = (opts.now ?? (() => new Date()))().getTime();
  const staleMs = opts.staleMs ?? STALE_MS;
  const fresh = (m: number): boolean => m >= 0 && now - m <= staleMs;
  const omegaDir = join(runsDir, "crew", safeSessionId(runId), "omega");
  if (fresh(logMtime)) return `log updated ${ageText(now - logMtime)}`;
  if (runs.some((r) => r.status === "running") && fresh(mtimeOf(runsDir, join(omegaDir, "workflow-runs.json")))) return "omega run running";
  if (tirionLive(runsDir, runId) && fresh(mtimeOf(runsDir, join(omegaDir, "live-tirion.json")))) return "tirion writing";
  return null;
}

function viewOf(opts: WatchOptions, runsDir: string, tail: Tail, state: WatchState, logMtime: number, runs: OmegaRunRow[]): WatchView {
  const fresh = liveReason(opts, runsDir, tail.runId, logMtime, runs, state);
  const restart = pendingRestart(tail.events);
  const supervised = !state.ended && supervisorAlive(opts, runsDir, tail.runId);
  const reason = fresh ?? (supervised ? "worker down, restarting" : null);
  const live = reason !== null;
  const workerDown = live && (restart !== null || fresh === null);
  const lastWrite = logMtime >= 0 ? new Date(logMtime).toISOString() : null;
  return {
    live,
    idle: !live,
    runId: tail.runId,
    startedAt: state.startedAt ?? null,
    finishedAt: live ? null : (state.ended?.at ?? lastWrite),
    liveReason: reason,
    workerDown,
    restart,
  };
}

/** The published report of this run, only once the log says publishing worked. */
function reportOf(tail: Tail, state: WatchState): { url: string } | null {
  if (state.publish?.ok !== true) return null;
  const date = [basename(dirname(tail.logFile)), String(tail.events[0]?.ts).slice(0, 10)].find((d) => RUN_DATE.test(d));
  return date ? { url: `${DEFAULT_PAGES_URL}runs/${date}/` } : null;
}

async function buildState(opts: WatchOptions, runsDir: string, tail: Tail, hiddenByReset?: boolean): Promise<unknown> {
  advance(runsDir, tail);
  const state = reduceEvents(tail.events, { runId: tail.runId, now: (opts.now ?? (() => new Date()))() });
  const logMtime = mtimeOf(runsDir, tail.logFile);
  const runs = await omegaRuns(runsDir, tail.runId);
  return {
    ...(opts.liveView ? { view: { ...viewOf(opts, runsDir, tail, state, logMtime, runs), ...(hiddenByReset === undefined ? {} : { hiddenByReset }) } } : {}),
    ...state,
    report: reportOf(tail, state),
    logUpdatedAt: logMtime >= 0 ? new Date(logMtime).toISOString() : null,
    servedAt: (opts.now ?? (() => new Date()))().toISOString(),
    omega: { runs },
    graph: graphFor(runsDir, tail.runId, state, runs),
    tirion: tirionLive(runsDir, tail.runId),
  };
}

function send(res: ServerResponse, code: number, type: string, body: string): void {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

/** The ?since= ISO time in ms; a missing or malformed value is ignored. */
function sinceOf(url: string): number | undefined {
  const raw = new URL(url, "http://127.0.0.1").searchParams.get("since");
  const ms = raw === null ? Number.NaN : Date.parse(raw);
  return Number.isNaN(ms) ? undefined : ms;
}

export async function startWatchServer(opts: WatchOptions): Promise<WatchServer> {
  const runsDir = resolve(opts.runsDir);
  const wanted = opts.runId === undefined ? undefined : safeSessionId(opts.runId);
  let tail: Tail | undefined;

  const current = (sinceMs?: number): Tail | undefined => {
    const id = pickRun(runsDir, wanted, sinceMs);
    if (!id) return undefined;
    if (!tail || tail.runId !== id) tail = openTail(runsDir, id);
    return tail;
  };

  const api = async (res: ServerResponse, url: string): Promise<void> => {
    const sinceMs = opts.liveView ? sinceOf(url) : undefined;
    const t = current(sinceMs);
    // pickRun only reads, so asking it again without the reset leaves the cached tail alone.
    let hiddenByReset: boolean | undefined;
    if (sinceMs !== undefined && t) {
      const unfiltered = pickRun(runsDir, wanted);
      hiddenByReset = unfiltered !== undefined && unfiltered !== t.runId;
    }
    if (!t && opts.liveView) return send(res, 200, "application/json", JSON.stringify({ view: EMPTY_VIEW, empty: true }));
    if (!t) return send(res, 404, "application/json", '{"error":"no run found"}');
    send(res, 200, "application/json", JSON.stringify(await buildState(opts, runsDir, t, hiddenByReset)));
  };

  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET") return send(res, 405, "text/plain; charset=utf-8", "method not allowed");
    if (path === "/") return send(res, 200, "text/html; charset=utf-8", readFileSync(PAGE_FILE, "utf8"));
    if (path !== "/api/state") return send(res, 404, "text/plain; charset=utf-8", "not found");
    api(res, req.url ?? "").catch(() => send(res, 500, "application/json", '{"error":"internal"}'));
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port, "127.0.0.1", () => ok());
  });
  const port = (server.address() as AddressInfo).port;
  return { server, port, close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "run-id": { type: "string" }, port: { type: "string", default: "4400" }, "runs-dir": { type: "string", default: "runs" } } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("invalid --port");
  const w = await startWatchServer({ runsDir: values["runs-dir"] ?? "runs", port, liveView: loadOmegaSwitches().liveView, ...(values["run-id"] ? { runId: values["run-id"] } : {}) });
  console.log(`watching on http://127.0.0.1:${w.port}/`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
