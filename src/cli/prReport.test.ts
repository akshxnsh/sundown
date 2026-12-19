import { test } from "node:test";
import assert from "node:assert/strict";
import { reportToPullRequest, sendBackLines } from "./prReport.ts";
import type { CourtVerdict, QueueEntry, SurgeryResult } from "../types.ts";

const entry: QueueEntry = { repo: "t", flag: "new_ui", decision: "queued", evidence: ["a.go:1"], baselineTests: ["TestA"], owner: "alice" };
const surgery: SurgeryResult = { branch: "sundown/new_ui", tirionSessionId: "sess-9", filesChanged: ["a.go"], linesRemoved: 1, linesAdded: 1, tirionOk: true };
const checks = (sonarPassed: boolean): CourtVerdict["checks"] => [
  { name: "boundaries", passed: true, detail: "ok" },
  { name: "build", passed: true, detail: "ok" },
  { name: "behaviour", passed: true, detail: "ok" },
  { name: "leftovers", passed: true, detail: "no leftovers" },
  { name: "sonar", passed: sonarPassed, detail: sonarPassed ? "quality gate OK" : "quality gate ERROR\nAX-1: bad" },
];

function setup(events: { event: string; flag?: string; data?: unknown }[] = []) {
  const calls: { fn: string; arg: any }[] = [];
  const github = {
    updatePullRequestBody: async (a: any) => void calls.push({ fn: "body", arg: a }),
    commentOnPullRequest: async (a: any) => void calls.push({ fn: "comment", arg: a }),
    addLabels: async (a: any) => void calls.push({ fn: "labels", arg: a }),
  };
  const deps = {
    github, repo: "me/fork", repoDir: "/r", baseBranch: "main",
    adapter: { isTestFile: (p: string) => p.endsWith("_test.go") },
    events: () => events,
    numstat: () => [{ path: "a.go", added: 2, removed: 5 }, { path: "a_test.go", added: 1, removed: 0 }],
  };
  return { calls, deps };
}

test("ready verdict rewrites body, comments the five checks and labels", async () => {
  const s = setup([
    { event: "send_back_reason", flag: "new_ui", data: { reason: "fix\nthe thing" } },
    { event: "send_back", flag: "new_ui", data: { attempt: 1, failedChecks: ["sonar"], sonarIssueKeys: ["AX-1"] } },
    { event: "send_back", flag: "other", data: { attempt: 1, failedChecks: ["build"] } },
  ]);
  const verdict: CourtVerdict = { outcome: "ready", attempt: 2, checks: checks(true), prUrl: "https://github.com/me/fork/pull/7" };
  await reportToPullRequest(s.deps, { entry, surgery, verdict });
  assert.deepEqual(s.calls.map((c) => c.fn), ["body", "comment", "labels"]);
  const body: string = s.calls[0]!.arg.body;
  assert.equal(s.calls[0]!.arg.number, 7);
  assert.match(body, /Lines removed: 5, lines added: 3/);
  assert.match(body, /- a\.go \(\+2 -5\)/);
  assert.match(body, /## Tests changed\n- a_test\.go\n/);
  assert.match(body, /## SonarQube gate\nquality gate OK/);
  assert.match(body, /## Retries\n1\n/);
  assert.match(body, /## What Court sent back\n- Attempt 1, failed sonar \(SonarQube: AX-1\): fix the thing\n/);
  assert.doesNotMatch(body, /failed build/);
  assert.match(body, /Suggested reviewer: alice/);
  assert.match(body, /- TestA/);
  const comment: string = s.calls[1]!.arg.body;
  assert.match(comment, /^## Court verdict/);
  assert.equal(comment.split("\n").filter((l) => /^\| (boundaries|build|behaviour|leftovers|sonar) \|/.test(l)).length, 5);
  assert.deepEqual(s.calls[2]!.arg.labels, ["sundown", "needs-human-review"]);
});

test("held verdict with a PR comments the reason and adds sundown-held", async () => {
  const s = setup();
  const verdict: CourtVerdict = { outcome: "held", attempt: 3, checks: checks(false), prUrl: "https://github.com/me/fork/pull/8", reasonForSurgeon: "SonarQube result unavailable" };
  await reportToPullRequest(s.deps, { entry: { ...entry, owner: undefined as never }, surgery, verdict });
  assert.deepEqual(s.calls.map((c) => c.fn), ["body", "comment", "labels", "comment", "labels"]);
  assert.match(s.calls[3]!.arg.body, /SonarQube result unavailable/);
  assert.deepEqual(s.calls[4]!.arg.labels, ["sundown-held"]);
  assert.doesNotMatch(s.calls[0]!.arg.body, /Suggested reviewer/);
});

test("held verdict without a PR makes no github calls", async () => {
  const s = setup();
  const r = await reportToPullRequest(s.deps, { entry, surgery, verdict: { outcome: "held", attempt: 1, checks: checks(false), reasonForSurgeon: "x" } });
  assert.equal(r.updated, false);
  assert.equal(s.calls.length, 0);
});

test("sendBackLines is empty without send_back events", () => {
  assert.deepEqual(sendBackLines([], "x"), []);
});
