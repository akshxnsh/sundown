import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "../types.ts";
import { startWatchServer } from "./watch.ts";

const RUN = "watch-test-1";
let n = 0;

function ev(event: string, flag?: string, data?: unknown): string {
  const ts = new Date(Date.UTC(2026, 11, 21, 1, 0, n++)).toISOString();
  const e: LogEvent = { ts, runId: RUN, agent: "system", event, ...(flag ? { flag } : {}), ...(data !== undefined ? { data } : {}) };
  return JSON.stringify(e) + "\n";
}

function setup(): { root: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), "sundown-watchcli-"));
  mkdirSync(join(root, "crew", RUN), { recursive: true });
  mkdirSync(join(root, "2026-12-21"), { recursive: true });
  const log = join(root, "2026-12-21", `${RUN}.jsonl`);
  writeFileSync(join(root, "crew", RUN, "meta.json"), JSON.stringify({ runId: RUN, targetName: "t", logPath: `2026-12-21/${RUN}.jsonl` }));
  writeFileSync(
    log,
    ev("run_start", undefined, { minHours: 6 }) + ev("step_start", "flag_a", { step: "surgeon" }) + "not json\n" + ev("court_verdict", "flag_a", { outcome: "ready" }),
  );
  return { root, log };
}

function listAll(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => String(p)).sort();
}

async function get(port: number, path: string, method = "GET"): Promise<{ status: number; body: string; cache: string | null }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  return { status: r.status, body: await r.text(), cache: r.headers.get("cache-control") };
}

test("serves state, page, 404, loopback only, writes nothing, sees appended lines", async () => {
  const { root, log } = setup();
  const before = listAll(root);
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => new Date("2026-12-21T02:00:00Z") });
  try {
    assert.equal((w.server.address() as { address: string }).address, "127.0.0.1");

    const st = await get(w.port, "/api/state");
    assert.equal(st.status, 200);
    assert.equal(st.cache, "no-store");
    const s = JSON.parse(st.body) as { runId: string; counts: { ready: number }; flags: unknown[]; omega: { runs: unknown[] }; graph: unknown; tirion: unknown };
    assert.equal(s.runId, RUN);
    assert.equal(s.counts.ready, 1);
    assert.deepEqual(s.omega.runs, []);
    assert.equal(s.graph, null);
    assert.equal(s.tirion, null);

    const page = await get(w.port, "/");
    assert.equal(page.status, 200);
    assert.ok(page.body.includes("<html"));
    assert.ok(!page.body.includes("innerHTML"));

    assert.equal((await get(w.port, "/x")).status, 404);
    assert.equal((await get(w.port, "/api/state", "POST")).status, 405);

    appendFileSync(log, ev("step_start", "flag_b", { step: "scout" }));
    const s2 = JSON.parse((await get(w.port, "/api/state")).body) as { flags: unknown[] };
    assert.equal(s2.flags.length, 2);
  } finally {
    await w.close();
  }
  appendFileSync(log, "");
  assert.deepEqual(listAll(root), before);
  rmSync(root, { recursive: true, force: true });
});

test("a ../ meta.logPath or run id reads nothing", async () => {
  const { root } = setup();
  const outside = join(root, "..", `outside-${RUN}.jsonl`);
  writeFileSync(outside, ev("step_start", "secret_flag", { step: "surgeon" }));
  writeFileSync(join(root, "crew", RUN, "meta.json"), JSON.stringify({ runId: RUN, targetName: "t", logPath: `../outside-${RUN}.jsonl` }));
  const w = await startWatchServer({ runsDir: root, port: 0 });
  try {
    const r = await get(w.port, "/api/state");
    assert.equal(r.status, 404);
    assert.ok(!r.body.includes("secret_flag"));
  } finally {
    await w.close();
    rmSync(outside, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
  await assert.rejects(startWatchServer({ runsDir: root, runId: "..%2f..%2fx", port: 0 }));
});

test("rejects an unsafe run id", async () => {
  await assert.rejects(startWatchServer({ runsDir: tmpdir(), runId: "../x", port: 0 }));
});

test("graph reads the flag run's checkpoint (flags/run-flag-<flag>/run-flag-<flag>/) and its send-back loop", async () => {
  const { root } = setup();
  const dir = join(root, "crew", RUN, "flags", "run-flag-flag_a", "run-flag-flag_a");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "checkpoint.json"),
    JSON.stringify({ completedNodeIds: ["scout", "surgeon"], nextNodeIds: ["courtCheck"], state: { loops: { "courtverdict-surgeon": { pass: 2, maxPasses: 3 } } } }),
  );
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => new Date("2026-12-21T02:00:00Z") });
  try {
    const s = JSON.parse((await get(w.port, "/api/state")).body) as { servedAt: string; graph: Record<string, unknown> };
    assert.equal(s.servedAt, "2026-12-21T02:00:00.000Z");
    assert.equal(s.graph.flag, "flag_a");
    assert.equal(s.graph.omegaRunId, "run-flag-flag_a");
    assert.deepEqual(s.graph.completedNodeIds, ["scout", "surgeon"]);
    assert.equal(s.graph.loopPass, 2);
    assert.equal(s.graph.maxPasses, 3);
    assert.equal(s.graph.sendBacks, 1);
  } finally {
    await w.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- live view (liveView on) ----
import { createHash } from "node:crypto";
import { readFileSync, statSync, utimesSync } from "node:fs";

const NOW = new Date("2026-12-21T02:00:00Z");
const minAgo = (m: number): Date => new Date(NOW.getTime() - m * 60_000);
const at = (hhmm: string): string => `2026-12-21T${hhmm}:00.000Z`;

interface ViewBody { view: { live: boolean; idle: boolean; runId: string | null; startedAt: string | null; finishedAt: string | null; liveReason: string | null }; empty?: boolean }

function touch(file: string, when: Date): void {
  utimesSync(file, when, when);
}

function lvRoot(): string {
  return mkdtempSync(join(tmpdir(), "sundown-liveview-"));
}

/** A run dir with meta.json and a log whose events carry the given [event, hh:mm] pairs. */
function lvRun(root: string, id: string, events: Array<[string, string]>, logAge: number, metaAge = logAge): string {
  mkdirSync(join(root, "crew", id), { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  const log = join(root, "logs", `${id}.jsonl`);
  const lines = events.map(([event, t]) => JSON.stringify({ ts: at(t), runId: id, agent: "system", event }) + "\n");
  writeFileSync(log, lines.join(""));
  const meta = join(root, "crew", id, "meta.json");
  writeFileSync(meta, JSON.stringify({ runId: id, targetName: "t", logPath: `logs/${id}.jsonl` }));
  touch(log, minAgo(logAge));
  touch(meta, minAgo(metaAge));
  return log;
}

function lvOmegaFile(root: string, id: string, name: string, body: unknown, age: number): void {
  const dir = join(root, "crew", id, "omega");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(body));
  touch(join(dir, name), minAgo(age));
}

function runningStore(status: string): unknown[] {
  return [{ id: "wr1", workflowId: "sundown-x", traceId: "t", status, createdAt: at("00:10"), workflow: {}, input: {}, run: { steps: [], checkpoints: [] } }];
}

async function lvState(opts: { root: string; liveView?: boolean; runId?: string }, path = "/api/state"): Promise<{ status: number; json: ViewBody & Record<string, unknown> }> {
  const w = await startWatchServer({ runsDir: opts.root, port: 0, now: () => NOW, ...(opts.liveView === undefined ? {} : { liveView: opts.liveView }), ...(opts.runId ? { runId: opts.runId } : {}) });
  try {
    const r = await get(w.port, path);
    return { status: r.status, json: JSON.parse(r.body) as ViewBody & Record<string, unknown> };
  } finally {
    await w.close();
  }
}

const STARTED: Array<[string, string]> = [["run_start", "00:00"]];

test("liveView: an ended run is idle with finishedAt = its end time", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", [...STARTED, ["night_end", "00:30"]], 1);
  const { json } = await lvState({ root, liveView: true });
  assert.equal(json.view.live, false);
  assert.equal(json.view.idle, true);
  assert.equal(json.view.runId, "run-one-1");
  assert.equal(json.view.startedAt, at("00:00"));
  assert.equal(json.view.finishedAt, at("00:30"));
  assert.ok(Array.isArray(json.flags));
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a stale log without an end event is a crashed run, idle, finished at the last log write", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 30);
  const { json } = await lvState({ root, liveView: true });
  assert.equal(json.view.live, false);
  assert.equal(json.view.idle, true);
  assert.equal(json.view.finishedAt, minAgo(30).toISOString());
  assert.equal(json.view.liveReason, null);
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a fresh log is live with a reason", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 3);
  const { json } = await lvState({ root, liveView: true });
  assert.equal(json.view.live, true);
  assert.equal(json.view.idle, false);
  assert.equal(json.view.liveReason, "log updated 3m ago");
  assert.equal(json.view.finishedAt, null);
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a stale log but a fresh running omega store is live; a stale or finished store is not", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 60);
  lvOmegaFile(root, "run-one-1", "workflow-runs.json", runningStore("running"), 2);
  const live = await lvState({ root, liveView: true });
  assert.equal(live.json.view.live, true);
  assert.equal(live.json.view.liveReason, "omega run running");
  lvOmegaFile(root, "run-one-1", "workflow-runs.json", runningStore("running"), 40);
  assert.equal((await lvState({ root, liveView: true })).json.view.live, false);
  lvOmegaFile(root, "run-one-1", "workflow-runs.json", runningStore("completed"), 2);
  assert.equal((await lvState({ root, liveView: true })).json.view.live, false);
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a fresh unended live-tirion.json is live; an ended one is not", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 60);
  lvOmegaFile(root, "run-one-1", "live-tirion.json", { text: "x" }, 1);
  const live = await lvState({ root, liveView: true });
  assert.equal(live.json.view.liveReason, "tirion writing");
  lvOmegaFile(root, "run-one-1", "live-tirion.json", { text: "x", ended: true }, 1);
  assert.equal((await lvState({ root, liveView: true })).json.view.live, false);
  rmSync(root, { recursive: true, force: true });
});

test("liveView off: no view key, 404 with no run, since ignored", async () => {
  const root = lvRoot();
  assert.equal((await lvState({ root, liveView: false })).status, 404);
  lvRun(root, "run-one-1", STARTED, 3);
  const a = await lvState({ root, liveView: false });
  assert.equal("view" in a.json, false);
  const b = await lvState({ root }, "/api/state?since=2030-01-01T00:00:00Z");
  assert.equal(b.status, 200);
  assert.equal(b.json.runId, "run-one-1");
  assert.equal("view" in b.json, false);
  rmSync(root, { recursive: true, force: true });
});

test("liveView: no run at all is a 200 empty shape", async () => {
  const root = lvRoot();
  const r = await lvState({ root, liveView: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { view: { live: false, idle: true, runId: null, startedAt: null, finishedAt: null, liveReason: null }, empty: true });
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a newer run created while the page is open is switched to; a pinned run id is not", async () => {
  const root = lvRoot();
  lvRun(root, "run-old-1", STARTED, 10);
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => NOW, liveView: true });
  const pinned = await startWatchServer({ runsDir: root, port: 0, now: () => NOW, liveView: true, runId: "run-old-1" });
  try {
    const first = JSON.parse((await get(w.port, "/api/state")).body) as ViewBody;
    assert.equal(first.view.runId, "run-old-1");
    lvRun(root, "run-new-2", [["run_start", "01:50"]], 1);
    const second = JSON.parse((await get(w.port, "/api/state")).body) as ViewBody & { startedAt: string };
    assert.equal(second.view.runId, "run-new-2");
    assert.equal(second.view.live, true);
    assert.equal(second.startedAt, at("01:50"));
    const pin = JSON.parse((await get(pinned.port, "/api/state")).body) as ViewBody;
    assert.equal(pin.view.runId, "run-old-1");
  } finally {
    await w.close();
    await pinned.close();
    rmSync(root, { recursive: true, force: true });
  }
});

interface FileSnap { size: number; mtimeMs: number; sha: string }

function snapshot(root: string): Map<string, FileSnap> {
  const out = new Map<string, FileSnap>();
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    const full = join(root, String(rel));
    const st = statSync(full);
    if (!st.isFile()) continue;
    out.set(String(rel), { size: st.size, mtimeMs: st.mtimeMs, sha: createHash("sha256").update(readFileSync(full)).digest("hex") });
  }
  return out;
}

test("liveView: reset (?since=) leaves every file untouched and picks later runs normally", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", [...STARTED, ["step_start", "00:05"]], 5, 60);
  lvOmegaFile(root, "run-one-1", "workflow-runs.json", runningStore("running"), 5);
  lvOmegaFile(root, "run-one-1", "live-tirion.json", { text: "x" }, 5);
  const cpDir = join(root, "crew", "run-one-1", "flags", "run-flag-a", "run-flag-a");
  mkdirSync(cpDir, { recursive: true });
  writeFileSync(join(cpDir, "checkpoint.json"), JSON.stringify({ completedNodeIds: ["scout"] }));
  writeFileSync(join(root, "crew", "run-one-1", "court-result.json"), JSON.stringify({ outcome: "ready" }));
  const before = snapshot(root);
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => NOW, liveView: true });
  try {
    const since = encodeURIComponent(at("05:00"));
    for (let i = 0; i < 2; i++) {
      const r = await get(w.port, `/api/state?since=${since}`);
      assert.equal(r.status, 200);
      assert.deepEqual(JSON.parse(r.body), { view: { live: false, idle: true, runId: null, startedAt: null, finishedAt: null, liveReason: null }, empty: true });
    }
    assert.deepEqual(snapshot(root), before);
    const bad = JSON.parse((await get(w.port, "/api/state?since=garbage")).body) as ViewBody;
    assert.equal(bad.view.runId, "run-one-1");
    assert.deepEqual(snapshot(root), before);

    lvRun(root, "run-two-2", [["run_start", "06:00"]], 1);
    const r = JSON.parse((await get(w.port, `/api/state?since=${since}`)).body) as ViewBody;
    assert.equal(r.view.runId, "run-two-2");
    assert.equal(r.view.startedAt, at("06:00"));
  } finally {
    await w.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("liveView: POST, PUT and DELETE are 405", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 3);
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => NOW, liveView: true });
  try {
    for (const m of ["POST", "PUT", "DELETE"]) assert.equal((await get(w.port, "/api/state?since=2026-12-21T00:00:00Z", m)).status, 405);
  } finally {
    await w.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- LV1b: pull-the-plug (worker killed, supervisor restarts it) ----
function lvAppend(log: string, event: string, t: string, data?: unknown): void {
  appendFileSync(log, JSON.stringify({ ts: at(t), runId: "run-one-1", agent: "system", event, ...(data !== undefined ? { data } : {}) }) + "\n");
}

interface PlugBody {
  view: ViewBody["view"] & { workerDown: boolean; restart: { attempt: number; backoffSec: number; at: string } | null };
  timeline: { text: string; ts: string }[];
}

async function lvPlug(root: string, alive: boolean): Promise<PlugBody> {
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => NOW, liveView: true, pidAlive: () => alive });
  try {
    return JSON.parse((await get(w.port, "/api/state")).body) as PlugBody;
  } finally {
    await w.close();
  }
}

test("liveView: pull-the-plug sequence on one run id never goes idle while the supervisor lives", async () => {
  const root = lvRoot();
  const log = lvRun(root, "run-one-1", STARTED, 2);
  writeFileSync(join(root, "crew", "run-one-1", "night.lock"), JSON.stringify({ pid: 4242, startedAt: at("00:00") }));
  const a = (await lvPlug(root, true)).view;
  assert.equal(a.live, true);
  assert.equal(a.workerDown, false);

  lvAppend(log, "supervisor_restart", "00:05", { attempt: 1, exitCode: 1, signal: null, backoffSec: 30, mode: "resume" });
  touch(log, minAgo(40));
  const b = (await lvPlug(root, true)).view;
  assert.equal(b.live, true);
  assert.equal(b.idle, false);
  assert.equal(b.workerDown, true);
  assert.equal(b.restart?.backoffSec, 30);
  assert.equal(b.restart?.attempt, 1);
  assert.equal(b.finishedAt, null);

  lvAppend(log, "run_resume", "00:40");
  touch(log, minAgo(1));
  const c = await lvPlug(root, true);
  assert.equal(c.view.live, true);
  assert.equal(c.view.workerDown, false);
  assert.equal(c.view.runId, "run-one-1");
  assert.equal(c.view.restart, null);
  assert.ok(c.timeline.some((t) => t.text === "Worker down (exit 1), restarting in 30s (attempt 1)"));
  assert.ok(c.timeline.some((t) => t.text === "Run resumed after a restart"));

  touch(log, minAgo(40));
  const d = (await lvPlug(root, false)).view;
  assert.equal(d.live, false);
  assert.equal(d.idle, true);

  lvAppend(log, "supervisor_end", "00:50", { reason: "done" });
  const e = (await lvPlug(root, true)).view;
  assert.equal(e.live, false);
  assert.equal(e.idle, true);
  assert.equal(e.finishedAt, at("00:50"));
  rmSync(root, { recursive: true, force: true });
});

test("report url appears only after a successful publish", async () => {
  const { root, log } = setup();
  const w = await startWatchServer({ runsDir: root, port: 0, now: () => NOW });
  const report = async (): Promise<unknown> => (JSON.parse((await get(w.port, "/api/state")).body) as { report: unknown }).report;
  try {
    assert.equal(await report(), null);
    appendFileSync(log, ev("supervisor_publish", undefined, { ok: true }));
    assert.deepEqual(await report(), { url: "https://akshxnsh.github.io/sundown/runs/2026-12-21/" });
    appendFileSync(log, ev("supervisor_publish", undefined, { ok: false, reason: "push refused" }));
    assert.equal(await report(), null);
  } finally {
    await w.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- hiddenByReset: does ?since= actually hide something? ----
test("liveView: without ?since= the view has no hiddenByReset key", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 3);
  const { json } = await lvState({ root, liveView: true });
  assert.equal(json.view.runId, "run-one-1");
  assert.equal("hiddenByReset" in json.view, false);
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a ?since= after the only run's start gives the unchanged empty response", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 3);
  const { json } = await lvState({ root, liveView: true }, `/api/state?since=${encodeURIComponent(at("01:00"))}`);
  assert.deepEqual(json, { view: { live: false, idle: true, runId: null, startedAt: null, finishedAt: null, liveReason: null }, empty: true });
  rmSync(root, { recursive: true, force: true });
});

test("liveView: a ?since= before the run's start serves it with hiddenByReset false", async () => {
  const root = lvRoot();
  lvRun(root, "run-one-1", STARTED, 3);
  const { json } = await lvState({ root, liveView: true }, `/api/state?since=${encodeURIComponent("2026-12-20T23:00:00.000Z")}`);
  assert.equal(json.view.runId, "run-one-1");
  assert.equal((json.view as { hiddenByReset?: boolean }).hiddenByReset, false);
  rmSync(root, { recursive: true, force: true });
});
