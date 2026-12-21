// Read-only live view of a run:
//   node src/cli/watch.ts [--run-id id] [--port 4400] [--runs-dir runs]
// Serves on 127.0.0.1 only; reads logs and omega files, never writes to disk.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import type { LogEvent } from "../types.ts";
import { resolveInside, safeFlagName, safeSessionId } from "../validate.ts";
import { reduceEvents, type WatchState } from "../watch/state.ts";

const PAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "watch", "page.html");

export interface WatchOptions {
  runsDir: string;
  runId?: string;
  port: number;
  now?: () => Date;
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

function pickRun(runsDir: string, wanted?: string): string | undefined {
  const crew = inside(runsDir, "crew");
  if (wanted) return mtimeOf(runsDir, join(crew, safeSessionId(wanted), "meta.json")) >= 0 ? wanted : undefined;
  let best: { id: string; t: number } | undefined;
  for (const d of existsSync(crew) ? readdirSync(crew) : []) {
    try {
      safeSessionId(d);
    } catch {
      continue;
    }
    const t = mtimeOf(runsDir, join(crew, d, "meta.json"));
    if (t >= 0 && (!best || t > best.t)) best = { id: d, t };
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

async function omegaRuns(runsDir: string, runId: string): Promise<{ id: string; status: string; flag: string | null; steps: number }[]> {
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
      return { id: String(rec.id), status: String(rec.status), flag: typeof flag === "string" ? flag : null, steps };
    });
  } catch {
    return [];
  }
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function graphFor(runsDir: string, runId: string, state: WatchState): unknown {
  try {
    const flag = state.current?.flag ?? state.flags.filter((f) => f.status === "running").pop()?.flag;
    if (!flag) return null;
    const cp = asObj(readJson(runsDir, join(runsDir, "crew", safeSessionId(runId), "flags", safeFlagName(flag), "checkpoint.json")));
    if (!cp) return null;
    const pass = cp.loopPass;
    return {
      completedNodeIds: strList(cp.completedNodeIds),
      nextNodeIds: strList(cp.nextNodeIds ?? cp.scheduledNodeIds),
      loopPass: typeof pass === "number" ? pass : null,
    };
  } catch {
    return null;
  }
}

function tirionLive(runsDir: string, runId: string): unknown {
  const o = asObj(readJson(runsDir, join(runsDir, "crew", safeSessionId(runId), "omega", "live-tirion.json")));
  return o && !o.ended ? o : null;
}

async function buildState(opts: WatchOptions, runsDir: string, tail: Tail): Promise<unknown> {
  advance(runsDir, tail);
  const state = reduceEvents(tail.events, { runId: tail.runId, now: (opts.now ?? (() => new Date()))() });
  const logMtime = mtimeOf(runsDir, tail.logFile);
  return { ...state, logUpdatedAt: logMtime >= 0 ? new Date(logMtime).toISOString() : null, omega: { runs: await omegaRuns(runsDir, tail.runId) }, graph: graphFor(runsDir, tail.runId, state), tirion: tirionLive(runsDir, tail.runId) };
}

function send(res: ServerResponse, code: number, type: string, body: string): void {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

export async function startWatchServer(opts: WatchOptions): Promise<WatchServer> {
  const runsDir = resolve(opts.runsDir);
  const wanted = opts.runId === undefined ? undefined : safeSessionId(opts.runId);
  let tail: Tail | undefined;

  const current = (): Tail | undefined => {
    const id = pickRun(runsDir, wanted);
    if (!id) return undefined;
    if (!tail || tail.runId !== id) tail = openTail(runsDir, id);
    return tail;
  };

  const api = async (res: ServerResponse): Promise<void> => {
    const t = current();
    if (!t) return send(res, 404, "application/json", '{"error":"no run found"}');
    send(res, 200, "application/json", JSON.stringify(await buildState(opts, runsDir, t)));
  };

  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET") return send(res, 405, "text/plain; charset=utf-8", "method not allowed");
    if (path === "/") return send(res, 200, "text/html; charset=utf-8", readFileSync(PAGE_FILE, "utf8"));
    if (path !== "/api/state") return send(res, 404, "text/plain; charset=utf-8", "not found");
    api(res).catch(() => send(res, 500, "application/json", '{"error":"internal"}'));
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
  const w = await startWatchServer({ runsDir: values["runs-dir"] ?? "runs", port, ...(values["run-id"] ? { runId: values["run-id"] } : {}) });
  console.log(`watching on http://127.0.0.1:${w.port}/`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
