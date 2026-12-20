import { test } from "node:test";
import assert from "node:assert/strict";
import type { LogEvent } from "../types.ts";
import type { NightFacts } from "./facts.ts";
import { checkClaims, renderChecked, renderMarkdown, stripUnmatched, writeProse } from "./report.ts";

const facts: NightFacts = {
  flags: [
    {
      flag: "gpg_signing",
      outcome: "ready",
      prUrl: "https://example.test/pr/41",
      linesRemoved: 1240,
      linesAdded: 3,
      filesChanged: 16,
      retries: 1,
      sendBacks: [{ attempt: 1, checks: ["sonar"], sonarKeys: ["AZabc123"], line: 8 }],
      costUsd: 3.1,
      durationSec: 3700,
      tirionSessionIds: ["s1"],
      tirionCalls: 2,
      handoffs: [{ from: "scout", to: "surgeon", line: 6 }, { from: "surgeon", to: "court", line: 7 }],
      tirionCallsByRole: { surgeon: 2, testMedic: 1 },
      lessonsUsed: 0,
      restoredHolds: 0,
      evidence: [{ line: 33 }],
    },
    {
      flag: "old_nav",
      outcome: "held",
      linesRemoved: 0,
      linesAdded: 0,
      filesChanged: 0,
      retries: 0,
      sendBacks: [],
      holdReason: "issue #123 still open",
      costUsd: 0,
      durationSec: 0,
      tirionSessionIds: [],
      tirionCalls: 0,
      handoffs: [],
      tirionCallsByRole: {},
      lessonsUsed: 0,
      restoredHolds: 0,
      evidence: [{ line: 5 }],
    },
  ],
  totals: { ready: 1, held: 1, failed: 0, linesRemoved: 1240, costUsd: 3.1, durationSec: 22440, evidence: [{ line: 33 }, { line: 5 }] },
  restarts: [{ at: "2026-01-01T02:00:00.000Z", skipped: ["scout"], resumedAt: "surgeon", line: 21, evidence: [{ line: 21 }] }],
  limitPauses: { count: 1, totalWaitSec: 90, evidence: [{ line: 13 }] },
  queueLeft: { flags: ["next_flag"], count: 1, evidence: [{ line: 4 }] },
  sonar: { sendBacksWithKeys: 1, keysFound: ["AZabc123"], keysFixed: ["AZabc123"] },
};
test("report has a Who did what table and a SonarQube headline built from facts", () => {
  const md = renderMarkdown(facts);
  assert.match(md, /## Who did what/);
  assert.match(md, /\| flag \| scout \| surgeon \| test medic \| court \| outcome \|/);
  assert.match(md, /2 Tirion calls/);
  assert.match(md, /SonarQube caught 1 issue on Sundown's own pull requests; 1 was fixed after Court sent them back/);
  assert.match(md, /Restart at .*skipped scout/);
  assert.equal(checkClaims(md, facts).ok, true);
});

const calm: NightFacts = {
  ...facts,
  flags: [{ ...facts.flags[0]!, retries: 0, sendBacks: [] }],
  totals: { ...facts.totals, held: 0 },
  restarts: [],
  limitPauses: { count: 0, totalWaitSec: 0, evidence: [] },
};

test("a clean report passes the claim check and has all sections in order", () => {
  const md = renderMarkdown(facts);
  const order = ["Overnight:", "## Sunset notices", "## Held", "## What went wrong", "## Tonight's queue"].map((s) => md.indexOf(s));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1]!)));
  assert.match(md, /https:\/\/example\.test\/pr\/41/);
  assert.match(md, /issue #123 still open/);
  assert.match(md, /AZabc123/);
  assert.match(md, /1,240 dead lines/);
  for (const line of md.split("\n").filter((l) => l.startsWith("- "))) assert.match(line, /\[log (L\d+|n\/a)\]$/);
  assert.deepEqual(checkClaims(md, facts), { ok: true, unmatched: [] });
});

test("an injected prose line with an unmatched number is cut and logged", async () => {
  const events: unknown[] = [];
  const prose = { gpg_signing: "Cleared 12 flags in one night." };
  const r = renderChecked(facts, { prose, log: { write: (e) => events.push(e) } });
  assert.equal(r.cut.length, 1);
  assert.ok(!r.markdown.includes("12 flags"));
  assert.equal(r.check.ok, true);
  const e = events[0] as Pick<LogEvent, "agent" | "event" | "data">;
  assert.equal(e.agent, "nightEditor");
  assert.equal(e.event, "claim_cut");
  assert.deepEqual((e.data as { unmatched: string[] }).unmatched, ["12"]);
});

test("matching prose is kept; checkClaims flags bad urls, flag names and keys", () => {
  const kept = stripUnmatched(renderMarkdown(facts, { prose: { gpg_signing: "Removed 16 files." } }), facts);
  assert.equal(kept.cut.length, 0);
  assert.ok(kept.markdown.includes("Removed 16 files."));
  const bad = checkClaims("See https://evil.test/pr/9, `ghost_flag` and SONAR-77.", facts);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.unmatched, ["https://evil.test/pr/9", "ghost_flag", "SONAR-77"]);
});

test("a night with no failures still has the what-went-wrong section", () => {
  const md = renderMarkdown(calm);
  const section = md.slice(md.indexOf("## What went wrong"), md.indexOf("## Tonight's queue"));
  assert.match(section, /No failures tonight/);
  assert.match(section, /Largest change: `gpg_signing`/);
  assert.equal(checkClaims(md, calm).ok, true);
});

test("writeProse defaults to none and survives a failing model", async () => {
  assert.deepEqual(await writeProse(facts), {});
  assert.deepEqual(await writeProse(facts, async () => { throw new Error("down"); }), {});
  assert.deepEqual(await writeProse(facts, async () => "Nice.\nextra"), { gpg_signing: "Nice." });
});

const endAt = new Date(2026, 0, 2, 7, 5).toISOString();
const withEnd = (reason: string, over: Partial<NonNullable<NightFacts["nightEnd"]>> = {}): NightFacts => ({
  ...facts,
  nightEnd: { reason, endAtIso: endAt, reposDone: ["alpha", "beta"], reposNotDone: [], line: 44, ...over },
});

test("the night-end line follows the headline for each reason and passes the claim check", () => {
  const exhausted = renderMarkdown(withEnd("repos_exhausted"));
  assert.match(exhausted, /\n\nWhy the night ended: every repo on the list was scanned and its safe flags cleared \(alpha, beta\)\. \[log L44\]\n\n## Sunset notices/);
  assert.ok(exhausted.indexOf("SonarQube caught") < exhausted.indexOf("Why the night ended"));
  assert.equal(checkClaims(exhausted, withEnd("repos_exhausted")).ok, true);

  const late = withEnd("end_time", { reposDone: ["alpha"], reposNotDone: ["beta", "gamma"] });
  const lateMd = renderMarkdown(late);
  assert.match(lateMd, /Why the night ended: the end time \(07:05\) arrived and the next flag could not finish before it\. Not reached: beta, gamma\. \[log L44\]/);
  assert.equal(checkClaims(lateMd, late).ok, true);
  assert.match(renderMarkdown(withEnd("end_time")), /Not reached: none\./);

  const budget = renderMarkdown(withEnd("budget"));
  assert.match(budget, /Why the night ended: the budget cap was reached\. \[log L44\]/);
  assert.equal(checkClaims(budget, withEnd("budget")).ok, true);
});

test("without a night_end event the report has no night-end line", () => {
  assert.doesNotMatch(renderMarkdown(facts), /Why the night ended/);
});
