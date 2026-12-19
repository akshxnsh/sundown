import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLesson, loadLessons } from "./lessons.ts";
import { buildSurgeonPrompt } from "../agents/surgeon.ts";
import { runCourtLoop } from "../agents/courtLoop.ts";
import { goAdapter } from "../targets/go.ts";
import type { Check } from "../agents/court.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "lessons-"));

test("duplicates are dropped", () => {
  const dir = tmp();
  assert.equal(appendLesson(dir, { flag: "a", check: "build", text: "unused import" }), true);
  assert.equal(appendLesson(dir, { flag: "b", check: "build", text: "unused import" }), false);
  assert.equal(readFileSync(join(dir, "lessons.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("text is capped at 200 chars and invalid lessons are refused", () => {
  const dir = tmp();
  appendLesson(dir, { flag: "a", check: "build", text: "x".repeat(500) });
  assert.equal(loadLessons(dir)[0]!.length, 200);
  assert.equal(appendLesson(dir, { flag: "../evil", check: "build", text: "t" }), false);
  assert.equal(appendLesson(dir, { flag: "a", check: "bad check!", text: "t" }), false);
  assert.equal(appendLesson(dir, { flag: "a", check: "build", text: "   " }), false);
});

test("loadLessons returns at most max, newest kept", () => {
  const dir = tmp();
  for (const t of ["l1", "l2", "l3", "l4"]) appendLesson(dir, { flag: "a", check: "build", text: t });
  assert.deepEqual(loadLessons(dir), ["l2", "l3", "l4"]);
  assert.deepEqual(loadLessons(dir, 1), ["l4"]);
  assert.deepEqual(loadLessons(join(dir, "none")), []);
});

test("a lesson from flag A reaches flag B's prompt and never flag A's own", () => {
  const dir = tmp();
  appendLesson(dir, { flag: "flag_a", check: "build", text: "remove orphan helpers" });
  const prompt = (flag: string) =>
    buildSurgeonPrompt({ flag, flagFile: "x.go", evidence: ["x.go:1"], lessons: loadLessons(dir, 3, flag), adapter: goAdapter });
  assert.match(prompt("flag_b"), /Lessons from earlier flags: remove orphan helpers/);
  assert.doesNotMatch(prompt("flag_a"), /remove orphan helpers/);
});

test("court loop reports a lesson on send_back: first line, sonar keys only", async () => {
  const seen: [string, string][] = [];
  const bad: Check = { name: "build", passed: false, detail: "compile error in a.go\nsecret code line" };
  const sonar: Check = { name: "sonar", passed: false, detail: "quality gate ERROR\nS1: do not print code", sonarIssueKeys: ["S1", "S2"] };
  let n = 0;
  const ok: Check = { name: "build", passed: true, detail: "" };
  await runCourtLoop({
    flag: "f",
    surgeon: async () => undefined,
    testMedic: async () => undefined,
    checks123: async () => (n++ === 1 ? [bad] : [ok]),
    leftovers: async () => ({ name: "leftovers", passed: true, detail: "" }),
    flagGone: async () => ({ name: "flagGone", passed: true, detail: "" }),
    openPr: async () => ({ number: 1, url: "u", headSha: "s" }),
    sonar: async () => (seen.length === 0 ? sonar : { name: "sonar", passed: true, detail: "" }),
    reason: async () => "fix it",
    onLesson: (c, t) => seen.push([c, t]),
    log: { write: () => undefined },
  });
  assert.deepEqual(seen[0], ["sonar", "SonarQube issues S1, S2"]);
  assert.deepEqual(seen[1], ["build", "compile error in a.go"]);
});
