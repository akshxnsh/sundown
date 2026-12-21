import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LimitError } from "../crew/pacing.ts";
import { buildIssuePrompt, decideFlag, tirionAskModel } from "./decide.ts";

const fake = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "fake-tirion.mjs");

const cand = { name: "newThing", file: "registry.go", line: 3, stage: "GeneralAvailability", ageDays: 400 };

test("stageOk decides which stages hold, and the default reason is unchanged", async () => {
  const base = { usable: true, detail: "ok" };
  const log = { write: () => {} };
  const held = await decideFlag({ candidate: { ...cand, stage: "Beta" }, baseline: base, log });
  assert.equal(held.reason, "stage is Beta, not GeneralAvailability");
  const allowed = await decideFlag({ candidate: { ...cand, stage: "Beta" }, baseline: base, stageOk: ["Beta"], log });
  assert.equal(allowed.decision, "remove");
  const other = await decideFlag({ candidate: cand, baseline: base, stageOk: ["GA", "Stable"], log });
  assert.equal(other.reason, "stage is GeneralAvailability, not GA or Stable");
});
const okBase = { usable: true, detail: "ok" };

function mk() {
  const events: any[] = [];
  return { events, log: { write: (e: any) => events.push(e) } };
}

test("rule holds: baseline, age, stage", async () => {
  const a = mk();
  const r1 = await decideFlag({ candidate: cand, baseline: { usable: false, detail: "no tests" }, log: a.log });
  assert.equal(r1.decision, "hold");
  assert.equal(r1.source, "rule");
  assert.match(r1.reason, /baseline not usable/);

  const r2 = await decideFlag({ candidate: { ...cand, ageDays: 10 }, baseline: okBase, log: a.log });
  assert.deepEqual([r2.decision, r2.source], ["hold", "rule"]);
  assert.match(r2.reason, /too new/);

  const r2b = await decideFlag({ candidate: { ...cand, ageDays: 50 }, baseline: okBase, minAgeDays: 30, log: a.log });
  assert.equal(r2b.decision, "remove");

  const r3 = await decideFlag({ candidate: { ...cand, stage: "Beta" }, baseline: okBase, log: a.log });
  assert.deepEqual([r3.decision, r3.source], ["hold", "rule"]);
  assert.match(r3.reason, /Beta/);
  assert.equal(a.events.filter((e) => e.event === "decision").length, 4);
});

test("rule holds: age unknown (no ageDays) is held, not let through", async () => {
  const a = mk();
  const { ageDays: _omit, ...noAge } = cand;
  const r = await decideFlag({ candidate: noAge, baseline: okBase, log: a.log });
  assert.equal(r.decision, "hold");
  assert.equal(r.source, "rule");
  assert.match(r.reason, /age unknown/);
});

test("rule holds: no read site outside registry, generated and docs-like files", async () => {
  const a = mk();
  const r = await decideFlag({ candidate: cand, baseline: { ...okBase, readSites: [] }, askModel: async () => { throw new Error("no model"); }, issueText: "x", log: a.log });
  assert.deepEqual(r, { decision: "hold", reason: "no read site in this repo; plugins outside it may still read the flag", source: "rule" });
  const ok = await decideFlag({ candidate: cand, baseline: { ...okBase, readSites: ["pkg/use.go"] }, log: a.log });
  assert.equal(ok.decision, "remove");
});

test("no issue text: remove by rule, no model call", async () => {
  const a = mk();
  let called = false;
  const r = await decideFlag({ candidate: cand, baseline: okBase, askModel: async () => { called = true; return ""; }, log: a.log });
  assert.deepEqual(r, { decision: "remove", reason: "on by default, old enough, baseline tests recorded; no linked issue", source: "rule" });
  assert.equal(called, false);
  assert.deepEqual(a.events, [{ agent: "scout", event: "decision", flag: "newThing", data: { decision: "remove", reason: r.reason, source: "rule" } }]);
});

test("model remove and hold, with model_call logged", async () => {
  const a = mk();
  const prompts: string[] = [];
  const ask = (answer: string) => async (p: string) => { prompts.push(p); return answer; };
  const r1 = await decideFlag({ candidate: cand, baseline: okBase, issueText: "rollout done in #12", askModel: ask('{"decision":"remove","reason":"rollout finished in #12."}'), log: a.log });
  assert.deepEqual(r1, { decision: "remove", reason: "rollout finished in #12.", source: "model" });
  const r2 = await decideFlag({ candidate: cand, baseline: okBase, issueText: "still needed", askModel: ask('{"decision":"hold","reason":"issue says still needed."}'), log: a.log });
  assert.deepEqual([r2.decision, r2.source], ["hold", "model"]);
  assert.match(prompts[0]!, /newThing/);
  assert.match(prompts[0]!, /rollout done in #12/);
  const calls = a.events.filter((e) => e.event === "model_call");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].data.prompt, prompts[0]);
});

test("garbage model answers hold, never remove", async () => {
  for (const bad of [
    "not json",
    "[]",
    "null",
    '{"decision":"remove"}',
    '{"reason":"x"}',
    '{"decision":"delete","reason":"x"}',
    '{"decision":"remove","reason":"  "}',
    '{"decision":"remove","reason":5}',
    '```json\n{"decision":"remove","reason":"x"}\n```',
  ]) {
    const a = mk();
    const r = await decideFlag({ candidate: cand, baseline: okBase, issueText: "t", askModel: async () => bad, log: a.log });
    assert.deepEqual(r, { decision: "hold", reason: "model answer unusable", source: "model" }, bad);
  }
  const a = mk();
  const r = await decideFlag({ candidate: cand, baseline: okBase, issueText: "t", askModel: async () => { throw new Error("boom"); }, log: a.log });
  assert.equal(r.decision, "hold");
});

test("buildIssuePrompt trims issue text to 6000 characters", () => {
  const p = buildIssuePrompt("f", "a".repeat(7000) + "ZZZ");
  assert.ok(!p.includes("ZZZ"));
  assert.ok(p.includes("a".repeat(6000)));
  assert.ok(!p.includes("a".repeat(6001)));
  assert.match(p, /"decision":"remove"\|"hold"/);
});

test("tirionAskModel uses fake Tirion read-only and leaves the scratch dir unchanged", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "scout-scratch-"));
  writeFileSync(join(scratch, "keep.txt"), "same");
  const calls = join(mkdtempSync(join(tmpdir(), "scout-calls-")), "calls.jsonl");
  process.env.FAKE_CALLS = calls;
  delete process.env.FAKE_FAIL_FIRST;
  delete process.env.FAKE_OUTCOME_FAIL_FIRST;
  delete process.env.FAKE_SPLIT;
  const ask = tirionAskModel({ scratchDir: scratch, bin: process.execPath, binArgs: [fake] });
  const text = await ask("question?");
  assert.equal(text, "all done");
  assert.deepEqual(readdirSync(scratch), ["keep.txt"]);
  assert.equal(readFileSync(join(scratch, "keep.txt"), "utf8"), "same");
  const args = JSON.parse(readFileSync(calls, "utf8").split("\n").filter(Boolean)[0]!) as string[];
  assert.ok(args.includes("--prompt"));
  const own = tirionAskModel({ bin: process.execPath, binArgs: [fake] });
  assert.equal(await own("q"), "all done");
});

test("tirionAskModel throws LimitError when Tirion is limited", async () => {
  process.env.FAKE_LIMIT = "1";
  try {
    const ask = tirionAskModel({ bin: process.execPath, binArgs: [fake] });
    await assert.rejects(ask("q"), LimitError);
  } finally {
    delete process.env.FAKE_LIMIT;
  }
});
