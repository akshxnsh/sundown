import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScout } from "./scout.ts";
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

const cands: Candidate[] = [
  { name: "newer", file: "x.go", line: 5, ageDays: 300 },
  { name: "oldest", file: "x.go", line: 9, ageDays: 900 },
  { name: "heldOne", file: "x.go", line: 7, ageDays: 500 },
  { name: "middle", file: "x.go", line: 2, ageDays: 400 },
];

function setup(extra: Record<string, unknown> = {}) {
  const events: any[] = [];
  const runsDir = mkdtempSync(join(tmpdir(), "scout-q-"));
  const now = new Date("2026-12-19T10:00:00Z");
  const opts = {
    targetName: "t1",
    targets,
    log: { write: (e: any) => events.push(e) },
    runsDir,
    now,
    discover: () => cands,
    countFiles: () => 1,
    listOpenBranches: async () => [],
    baseline: async (o: { flag: string }) => ({ units: ["u"], passing: [`Test_${o.flag}`], failing: [], usable: true, detail: "ok" }),
    decide: async (o: { candidate: Candidate }) =>
      o.candidate.name === "heldOne"
        ? ({ decision: "hold", reason: "still needed", source: "rule" } as const)
        : ({ decision: "remove", reason: "fine", source: "rule" } as const),
    ...extra,
  };
  return { events, runsDir, opts };
}

test("oldest flags go first; held entries carry holdReason; queue file written", async () => {
  const { events, runsDir, opts } = setup();
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.flag), ["oldest", "heldOne", "middle", "newer"]);
  assert.deepEqual(q.map((e) => e.decision), ["queued", "held", "queued", "queued"]);
  assert.equal(q[1]!.holdReason, "still needed");
  assert.equal(q[0]!.holdReason, undefined);
  assert.equal(q[0]!.repo, "t1");
  assert.deepEqual(q[0]!.evidence, ["x.go:9", "on by default", "age 900 days"]);
  assert.deepEqual(q[0]!.baselineTests, ["Test_oldest"]);
  const saved = JSON.parse(readFileSync(join(runsDir, "2026-12-19", "queue.json"), "utf8"));
  assert.deepEqual(saved, JSON.parse(JSON.stringify(q)));
  assert.equal(events.filter((e) => e.event === "queue_entry").length, 4);
});

test("limit stops after N queued entries; held ones do not count", async () => {
  const { opts } = setup({ limit: 2 });
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.flag), ["oldest", "heldOne", "middle"]);
  assert.equal(q.filter((e) => e.decision === "queued").length, 2);
});

test("the target's stageOk reaches decide", async () => {
  let seen: unknown;
  const t1 = targets.t1!;
  const { opts } = setup({
    targets: { t1: { ...t1, flagDiscovery: { ...t1.flagDiscovery, stageOk: ["Stable"] } } },
    discover: () => [cands[0]!],
    decide: async (o: { stageOk?: string[] }) => {
      seen = o.stageOk;
      return { decision: "remove", reason: "ok", source: "rule" };
    },
  });
  await runScout(opts as any);
  assert.deepEqual(seen, ["Stable"]);
});

test("issue link is added to evidence and issue text reaches decide", async () => {
  let seen: string | undefined;
  const { opts } = setup({
    discover: () => [cands[1]!],
    readIssue: () => "see https://github.com/o/n/issues/42 for details",
    decide: async (o: { issueText?: string }) => {
      seen = o.issueText;
      return { decision: "remove", reason: "ok", source: "model" };
    },
  });
  const q = await runScout(opts as any);
  assert.deepEqual(q[0]!.evidence, ["x.go:9", "https://github.com/o/n/issues/42", "on by default", "age 900 days"]);
  assert.match(seen ?? "", /issues\/42/);
});

test("dotted name is held, throwing decide is held, the rest still queue", async () => {
  const list: Candidate[] = [
    { name: "grafana.newPanelQueryErrorsUI", file: "x.go", line: 1, ageDays: 900 },
    { name: "boomFlag", file: "x.go", line: 2, ageDays: 800 },
    { name: "fine", file: "x.go", line: 3, ageDays: 700 },
  ];
  const { events, opts } = setup({
    discover: () => list,
    decide: async (o: { candidate: Candidate }) => {
      if (o.candidate.name === "boomFlag") throw new Error("decide exploded");
      return { decision: "remove", reason: "fine", source: "rule" };
    },
  });
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.decision), ["held", "held", "queued"]);
  assert.equal(q[0]!.holdReason, "flag name not supported (namespaced or unusual)");
  assert.equal(q[1]!.holdReason, "decide exploded");
  assert.ok(events.some((e) => e.event === "candidate_error" && e.flag === "boomFlag"));
});

test("ranks fewest files first, then oldest; logs scout_rank; holds too-large flags", async () => {
  const counts: Record<string, number> = { newer: 2, oldest: 5, heldOne: 2, middle: 40 };
  const { events, opts } = setup({ countFiles: (_d: string, f: string) => counts[f] });
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.flag), ["heldOne", "newer", "oldest", "middle"]);
  assert.equal(q[3]!.decision, "held");
  assert.equal(q[3]!.holdReason, "too large: 40 files read this flag (limit 12)");
  const rank = events.filter((e) => e.event === "scout_rank");
  assert.equal(rank.length, 1);
  assert.deepEqual(rank[0].data.flags[0], { flag: "heldOne", files: 2 });
  assert.equal(rank[0].data.flags.length, 4);
  assert.equal(rank[0].data.total, 4);
});

test("maxReadSiteFiles from the target overrides the default; limit counts queued only", async () => {
  const t = { t1: { ...targets.t1!, maxReadSiteFiles: 3 } };
  const counts: Record<string, number> = { newer: 4, oldest: 3, heldOne: 1, middle: 2 };
  const { opts } = setup({ targets: t, countFiles: (_d: string, f: string) => counts[f], limit: 1 });
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.flag), ["heldOne", "middle"]);
  assert.deepEqual(q.map((e) => e.decision), ["held", "queued"]);
});

test("owner is carried into evidence and the entry", async () => {
  const { opts } = setup({ discover: () => [{ ...cands[1]!, owner: "grafanaAuthnzSquad" }] });
  const q = await runScout(opts as any);
  assert.deepEqual(q[0]!.evidence, ["x.go:9", "on by default", "age 900 days", "owner grafanaAuthnzSquad"]);
  assert.equal(q[0]!.owner, "grafanaAuthnzSquad");
});

test("flag with an open sundown PR is held before baseline; others queue", async () => {
  let baselined: string[] = [];
  const { opts } = setup({
    discover: () => [cands[0]!, cands[1]!],
    listOpenBranches: async () => ["sundown/oldest"],
    baseline: async (o: { flag: string }) => {
      baselined.push(o.flag);
      return { units: ["u"], passing: [], failing: [], usable: true, detail: "ok" };
    },
  });
  const q = await runScout(opts as any);
  const old = q.find((e) => e.flag === "oldest")!;
  assert.equal(old.decision, "held");
  assert.equal(old.holdReason, "pull request already open");
  assert.equal(q.find((e) => e.flag === "newer")!.decision, "queued");
  assert.deepEqual(baselined, ["newer"]);
});

test("open PR lookup uses the target's branch prefix", async () => {
  const custom: Targets = { t1: { ...targets.t1!, pr: { titleTemplate: "x {flag}", area: "a", branchPrefix: "team/x/", labels: [] } } };
  const { opts } = setup({ targets: custom, discover: () => [cands[0]!, cands[1]!], listOpenBranches: async () => ["team/x/oldest", "sundown/newer"] });
  const q = await runScout(opts as any);
  assert.equal(q.find((e) => e.flag === "oldest")!.decision, "held");
  assert.equal(q.find((e) => e.flag === "newer")!.decision, "queued");
});

test("flag is queued when no PR is open", async () => {
  const { opts } = setup({ discover: () => [cands[1]!], listOpenBranches: async () => ["sundown/other"] });
  const q = await runScout(opts as any);
  assert.equal(q[0]!.decision, "queued");
});

test("flag is queued and open_pr_lookup_failed logged when lookup throws", async () => {
  const { events, opts } = setup({
    discover: () => [cands[1]!],
    listOpenBranches: async () => {
      throw new Error("gh down");
    },
  });
  const q = await runScout(opts as any);
  assert.equal(q[0]!.decision, "queued");
  assert.equal(events.filter((e) => e.event === "open_pr_lookup_failed").length, 1);
});

test("unknown target and failing baseline", async () => {
  const { opts } = setup();
  await assert.rejects(runScout({ ...opts, targetName: "nope" } as any), /unknown target/);
  const r = setup({
    discover: () => [cands[1]!],
    baseline: async () => {
      throw new Error("boom");
    },
    decide: async (o: { baseline: { usable: boolean; detail: string } }) => ({ decision: "hold", reason: o.baseline.detail, source: "rule" }),
  });
  const q = await runScout(r.opts as any);
  assert.equal(q[0]!.decision, "held");
  assert.match(q[0]!.holdReason!, /boom/);
});

test("shouldStop stops scanning, still writes the queue and logs how many were left", async () => {
  let asked = 0;
  const { events, runsDir, opts } = setup({ shouldStop: () => ++asked > 2 });
  const q = await runScout(opts as any);
  assert.deepEqual(q.map((e) => e.flag), ["oldest", "heldOne"]);
  const saved = JSON.parse(readFileSync(join(runsDir, "2026-12-19", "queue.json"), "utf8"));
  assert.equal(saved.length, 2);
  const stops = events.filter((e) => e.event === "scout_stopped_early");
  assert.equal(stops.length, 1);
  assert.equal(stops[0].agent, "scout");
  assert.equal(stops[0].data.unexamined, 2);
});

test("shouldStop that never fires changes nothing", async () => {
  const { events, opts } = setup({ shouldStop: () => false });
  const q = await runScout(opts as any);
  assert.equal(q.length, 4);
  assert.equal(events.filter((e) => e.event === "scout_stopped_early").length, 0);
});
