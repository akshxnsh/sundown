import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScout } from "./scout.ts";
import { runScoutAsWorkflow } from "./scoutGraph.ts";
import type { Targets } from "../targets/config.ts";
import type { Candidate } from "./discover.ts";

const targets: Targets = {
  t1: {
    repo: "o/n",
    adapter: "go",
    localDir: "repo",
    container: "",
    flagDiscovery: { globs: ["x.go"], onByDefault: "SetDefaults", ageSource: "none" },
    regenerate: [],
    generatedPaths: [],
  },
};

const cands: Candidate[] = [1, 2, 3, 4, 5, 6].map((n) => ({ name: `flag${n}`, file: "x.go", line: n, ageDays: 700 - 100 * n }));

interface Counters { baseline: string[]; discover: number }

function setup(extra: Record<string, unknown> = {}) {
  const events: any[] = [];
  const counters: Counters = { baseline: [], discover: 0 };
  const dir = mkdtempSync(join(tmpdir(), "scout-g-"));
  const opts = {
    targetName: "t1",
    targets,
    log: { write: (e: any) => events.push(e) },
    runsDir: join(dir, "runs"),
    storeDir: join(dir, "store"),
    now: new Date("2026-12-19T10:00:00Z"),
    discover: () => {
      counters.discover++;
      return cands;
    },
    countFiles: () => 1,
    listOpenBranches: async () => [],
    baseline: async (o: { flag: string }) => {
      counters.baseline.push(o.flag);
      return { units: ["u"], passing: [`Test_${o.flag}`], failing: [], usable: true, detail: "ok" };
    },
    decide: async (o: { candidate: Candidate }) =>
      o.candidate.name === "flag3"
        ? ({ decision: "hold", reason: "still needed", source: "rule" } as const)
        : ({ decision: "remove", reason: "fine", source: "rule" } as const),
    ...extra,
  };
  return { events, counters, dir, opts };
}

test("returns the same entries as runScout", async () => {
  const a = setup();
  const expected = await runScout(a.opts as any);
  const b = setup();
  const got = await runScoutAsWorkflow(b.opts as any);
  assert.deepEqual(got, expected);
  assert.equal(got.length, 6);
});

test("candidates.json holds the ranked candidate list after the first call", async () => {
  const { opts } = setup();
  await runScoutAsWorkflow(opts as any);
  const saved = JSON.parse(readFileSync(join(opts.storeDir, "candidates.json"), "utf8"));
  assert.deepEqual(saved, cands);
});

test("a kill after candidate 3 resumes at candidate 4 without rediscovering", async () => {
  const clean = setup();
  const expected = await runScoutAsWorkflow(clean.opts as any);

  const { opts, counters, events } = setup();
  let killed = true;
  const killLog = {
    write: (e: any) => {
      events.push(e);
      if (killed && e.event === "queue_entry" && e.flag === "flag4") throw new Error("killed");
    },
  };
  await assert.rejects(runScoutAsWorkflow({ ...opts, log: killLog } as any));
  assert.equal(counters.baseline.length, 4);
  assert.equal(counters.discover, 1);

  killed = false;
  counters.baseline.length = 0;
  const got = await runScoutAsWorkflow({ ...opts, log: killLog } as any);
  assert.deepEqual(counters.baseline, ["flag4", "flag5", "flag6"]);
  assert.equal(counters.discover, 1);
  assert.deepEqual(got, expected);
});

test("limit: 2 queues 2 and later steps skip without calling baseline", async () => {
  const { opts, counters } = setup({ limit: 2 });
  const got = await runScoutAsWorkflow(opts as any);
  assert.deepEqual(got.map((e) => e.flag), ["flag1", "flag2"]);
  assert.deepEqual(counters.baseline, ["flag1", "flag2"]);
  const expected = await runScout(setup({ limit: 2 }).opts as any);
  assert.deepEqual(got, expected);
});

test("shouldStop before candidate 2 logs scout_stopped_early and skips the rest", async () => {
  let calls = 0;
  const { opts, events, counters } = setup({ shouldStop: () => ++calls >= 2 });
  const got = await runScoutAsWorkflow(opts as any);
  assert.deepEqual(got.map((e) => e.flag), ["flag1"]);
  assert.deepEqual(counters.baseline, ["flag1"]);
  const stops = events.filter((e) => e.event === "scout_stopped_early");
  assert.equal(stops.length, 1);
  assert.deepEqual(stops[0].data, { target: "t1", unexamined: 5 });
  assert.ok(existsSync(join(opts.storeDir, "candidates.json")));
});
