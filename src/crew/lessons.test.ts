import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLesson, loadLessons } from "./lessons.ts";
import { buildSurgeonPrompt } from "../agents/surgeon.ts";
import { runCourtLoop } from "../agents/courtLoop.ts";
import { goAdapter } from "../targets/go.ts";
import type { Check } from "../agents/court.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "lessons-"));

const R = "acme/app";

test("duplicates are dropped", async () => {
  const dir = tmp();
  assert.equal(await appendLesson(dir, { flag: "a", check: "build", text: "unused import", repo: R }), true);
  assert.equal(await appendLesson(dir, { flag: "b", check: "build", text: "unused import", repo: R }), false);
  assert.equal(await appendLesson(dir, { flag: "b", check: "build", text: "unused import", repo: "acme/other" }), true);
  assert.deepEqual(await loadLessons(dir, R), ["unused import"]);
  assert.ok(existsSync(join(dir, "lessons.sqlite")));
});

test("text is capped at 200 chars and invalid lessons are refused", async () => {
  const dir = tmp();
  await appendLesson(dir, { flag: "a", check: "build", text: "x".repeat(500), repo: R });
  assert.equal((await loadLessons(dir, R))[0]!.length, 200);
  assert.equal(await appendLesson(dir, { flag: "../evil", check: "build", text: "t", repo: R }), false);
  assert.equal(await appendLesson(dir, { flag: "a", check: "bad check!", text: "t", repo: R }), false);
  assert.equal(await appendLesson(dir, { flag: "a", check: "build", text: "   ", repo: R }), false);
  assert.equal(await appendLesson(dir, { flag: "a", check: "build", text: "t", repo: "not a repo" }), false);
  assert.equal(await appendLesson(dir, { flag: "a", check: "build", text: "t" }), false);
});

test("loadLessons returns at most max, newest kept", async () => {
  const dir = tmp();
  for (const t of ["l1", "l2", "l3", "l4"]) await appendLesson(dir, { flag: "a", check: "build", text: t, repo: R });
  assert.deepEqual(await loadLessons(dir, R), ["l2", "l3", "l4"]);
  assert.deepEqual(await loadLessons(dir, R, 1), ["l4"]);
  assert.deepEqual(await loadLessons(join(dir, "none"), R), []);
});

test("lessons persist after reopening the store", async () => {
  const dir = tmp();
  await appendLesson(dir, { flag: "a", check: "build", text: "keep me", repo: R });
  assert.deepEqual(await loadLessons(dir, R), ["keep me"]);
  assert.deepEqual(await loadLessons(dir, R), ["keep me"]);
});

test("repo A's lesson is not returned for repo B but a general lesson is", async () => {
  const dir = tmp();
  await appendLesson(dir, { flag: "a", check: "build", text: "repo-a only", repo: "acme/a" });
  await appendLesson(dir, { flag: "a", check: "sonar", text: "SonarQube issues S1", repo: "acme/a" });
  assert.deepEqual(await loadLessons(dir, "acme/b"), ["SonarQube issues S1"]);
  assert.deepEqual(await loadLessons(dir, "acme/a"), ["repo-a only", "SonarQube issues S1"]);
  assert.deepEqual(await loadLessons(dir, "bad repo"), []);
});

test("a lesson from flag A reaches flag B's prompt and never flag A's own, across run ids", async () => {
  const mem = join(tmp(), "memory"); // stable dir shared by every run
  await appendLesson(mem, { flag: "flag_a", check: "build", text: "remove orphan helpers", repo: R }); // run 1
  const prompt = async (flag: string) =>
    buildSurgeonPrompt({ flag, flagFile: "x.go", evidence: ["x.go:1"], lessons: await loadLessons(mem, R, 3, flag), adapter: goAdapter }); // run 2
  assert.match(await prompt("flag_b"), /Lessons from earlier flags: remove orphan helpers/);
  assert.doesNotMatch(await prompt("flag_a"), /remove orphan helpers/);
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
    onLesson: async (c, t) => {
      seen.push([c, t]);
    },
    log: { write: () => undefined },
  });
  assert.deepEqual(seen[0], ["sonar", "SonarQube issues S1, S2"]);
  assert.deepEqual(seen[1], ["build", "compile error in a.go"]);
});
