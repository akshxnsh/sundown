import { test } from "node:test";
import assert from "node:assert/strict";
import { sendBackLines } from "./cli/prReport.ts";
import { summarize } from "./cli/run.ts";
import { buildFacts } from "./editor/facts.ts";
import { renderMarkdown } from "./editor/report.ts";
import { buildNightJson } from "./report/nightJson.ts";
import { mk } from "./report/testLog.ts";
import type { Spec } from "./report/testLog.ts";
import { reduceEvents } from "./watch/state.ts";

/** Repo a holds flag "shared" at Court; repo b then gets its own "shared" ready. */
const TWO_REPOS: Spec[] = [
  ["01:00:00", "system", "run_start", undefined, { target: "a" }],
  ["01:00:01", "system", "night_repo_start", undefined, { repo: "a" }],
  ["01:00:02", "scout", "queue_entry", "shared", { decision: "queued" }],
  ["01:01:00", "system", "step_start", "shared", { step: "surgeon" }],
  ["01:02:00", "court", "send_back", "shared", { attempt: 1, failedChecks: ["build"] }],
  ["01:03:00", "court", "court_verdict", "shared", { outcome: "held", reason: "build broke" }],
  ["01:10:00", "system", "night_repo_start", undefined, { repo: "b" }],
  ["01:10:01", "scout", "queue_entry", "shared", { decision: "queued" }],
  ["01:11:00", "system", "step_start", "shared", { step: "surgeon" }],
  ["01:12:00", "court", "court_verdict", "shared", { outcome: "ready" }],
];
const events = mk(TWO_REPOS).map((l) => l.event);

test("buildFacts keeps same-named flags of two repos apart", () => {
  const f = buildFacts(mk(TWO_REPOS));
  assert.deepEqual(f.flags.map((x) => [x.repo, x.flag, x.outcome, x.retries]), [["a", "shared", "held", 1], ["b", "shared", "ready", 0]]);
  assert.deepEqual([f.totals.ready, f.totals.held, f.queueLeft.count], [1, 1, 0]);
  // repo b's copy is still queued while repo a's is settled
  assert.deepEqual(buildFacts(mk(TWO_REPOS.slice(0, 8))).queueLeft.flags, ["shared"]);
  const md = renderMarkdown(f);
  assert.match(md, /`a \/ shared`: build broke/);
  assert.match(md, /`b \/ shared`: /);
});

test("buildNightJson gives each repo's flag its own entry and anchor", () => {
  const n = buildNightJson(mk(TWO_REPOS));
  assert.deepEqual(n.flags.map((x) => [x.repo, x.outcome, x.slug, x.sendBacks]), [["a", "held", "a-shared", 1], ["b", "ready", "b-shared", 0]]);
  assert.deepEqual([n.tiles.prsReady, n.tiles.held, n.run.queued, n.run.left], [1, 1, 2, 0]);
});

test("reduceEvents shows both rows and follows the current repo's flag", () => {
  const reduce = (to: number) => reduceEvents(events.slice(0, to), { runId: "r-1", now: new Date("2026-12-19T02:00:00Z") });
  const done = reduce(events.length);
  assert.deepEqual(done.flags.map((x) => [x.repo, x.status, x.sendBacks]), [["a", "held", 1], ["b", "ready", 0]]);
  assert.deepEqual([done.counts.ready, done.counts.held], [1, 1]);

  const running = reduce(9);
  assert.deepEqual(running.flags.map((x) => [x.repo, x.status]), [["a", "held"], ["b", "running"]]);
  assert.deepEqual([running.current?.repo, running.graphRepo], ["b", "b"]);
  assert.equal(running.story.text, "Surgeon is rewriting shared in b");
});

test("sendBackLines lists only the send-backs of the entry's repo", () => {
  assert.equal(sendBackLines(events, "shared", "a").length, 1);
  assert.equal(sendBackLines(events, "shared", "b").length, 0);
});

test("summarize counts holds only for the repo it is given", () => {
  const log = { read: () => events } as unknown as Parameters<typeof summarize>[0];
  const count = (repo: string) => {
    const c = summarize(log, "r-1", [{ repo, flag: "shared", decision: "queued", evidence: [], baselineTests: [] }], [{ flag: "shared", status: "done" }], repo);
    return [c.queued, c.ready, c.held];
  };
  assert.deepEqual(count("a"), [1, 0, 1]);
  assert.deepEqual(count("b"), [1, 1, 0]);
});
