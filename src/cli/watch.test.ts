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
