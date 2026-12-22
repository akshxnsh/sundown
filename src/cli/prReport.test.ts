import { test } from "node:test";
import assert from "node:assert/strict";
import { reportOnce, reportToPullRequest, sendBackLines } from "./prReport.ts";
import { goAdapter } from "../targets/go.ts";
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

function setup(events: { event: string; flag?: string; data?: unknown }[] = [], fail = false) {
  const warnings: string[] = [];
  const calls: { fn: string; arg: any }[] = [];
  const github = {
    updatePullRequestBody: async (a: any) => void calls.push({ fn: "body", arg: a }),
    commentOnPullRequest: async (a: any) => void calls.push({ fn: "comment", arg: a }),
    addLabels: async (a: any) => void calls.push({ fn: "labels", arg: a }),
    markReady: async (a: any) => { calls.push({ fn: "ready", arg: a }); if (fail) throw new Error("ready boom"); },
    closePullRequest: async (a: any) => { calls.push({ fn: "close", arg: a }); if (fail) throw new Error("close boom"); },
  };
  const deps = {
    github, warn: (m: string) => void warnings.push(m), repo: "me/fork", repoDir: "/r", baseBranch: "main",
    adapter: { ...goAdapter, isTestFile: (p: string) => p.endsWith("_test.go") },
    events: () => events,
    numstat: () => [{ path: "a.go", added: 2, removed: 5 }, { path: "a_test.go", added: 1, removed: 0 }],
  };
  return { calls, deps, warnings };
}

test("ready verdict rewrites body, comments the five checks and labels", async () => {
  const s = setup([
    { event: "send_back_reason", flag: "new_ui", data: { reason: "fix\nthe thing" } },
    { event: "send_back", flag: "new_ui", data: { attempt: 1, failedChecks: ["sonar"], sonarIssueKeys: ["AX-1"] } },
    { event: "send_back", flag: "other", data: { attempt: 1, failedChecks: ["build"] } },
  ]);
  const verdict: CourtVerdict = { outcome: "ready", attempt: 2, checks: checks(true), prUrl: "https://github.com/me/fork/pull/7" };
  await reportToPullRequest(s.deps, { entry, surgery, verdict });
  assert.deepEqual(s.calls.map((c) => c.fn), ["body", "comment", "labels", "ready"]);
  assert.equal(s.calls[3]!.arg.number, 7);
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

test("report body has How to review, footer and one trailing marker", async () => {
  const s = setup();
  const verdict: CourtVerdict = { outcome: "ready", attempt: 1, checks: checks(true), prUrl: "https://github.com/me/fork/pull/7" };
  await reportToPullRequest({ ...s.deps, bodyFooter: "See docs", runId: "run-90000" }, { entry: { ...entry, evidence: ["a.go:1", "on by default"] }, surgery, verdict });
  const body: string = s.calls[0]!.arg.body;
  assert.match(body, /## How to review/);
  assert.match(body, /- Test files changed: `a_test\.go`/);
  assert.match(body, /on by default, so behaviour/);
  assert.match(body, /Suggested reviewer: alice\n\nSee docs\n\n<!-- sundown: flag=new_ui run=run-90000 -->\n$/);
  assert.equal(body.split("<!-- sundown:").length, 2);
});

test("held verdict with a PR comments the reason and adds sundown-held", async () => {
  const s = setup();
  const verdict: CourtVerdict = { outcome: "held", attempt: 3, checks: checks(false), prUrl: "https://github.com/me/fork/pull/8", reasonForSurgeon: "SonarQube result unavailable" };
  await reportToPullRequest(s.deps, { entry: { ...entry, owner: undefined as never }, surgery, verdict });
  assert.deepEqual(s.calls.map((c) => c.fn), ["body", "comment", "labels", "comment", "labels", "close"]);
  assert.match(s.calls[5]!.arg.comment, /SonarQube result unavailable/);
  assert.match(s.calls[5]!.arg.comment, /closed this PR automatically/);
  assert.match(s.calls[5]!.arg.comment, /branch is kept/);
  assert.match(s.calls[3]!.arg.body, /SonarQube result unavailable/);
  assert.deepEqual(s.calls[4]!.arg.labels, ["sundown-held"]);
  assert.doesNotMatch(s.calls[0]!.arg.body, /Suggested reviewer/);
});

test("held with empty reason summarises failed checks in the close comment", async () => {
  const s = setup();
  const verdict: CourtVerdict = { outcome: "held", attempt: 3, checks: checks(false), prUrl: "https://github.com/me/fork/pull/8" };
  await reportToPullRequest(s.deps, { entry, surgery, verdict });
  assert.match(s.calls.at(-1)!.arg.comment, /sonar: quality gate ERROR/);
});

test("markReady or close throwing does not crash the report; it warns", async () => {
  const s = setup([], true);
  const url = "https://github.com/me/fork/pull/8";
  const r1 = await reportToPullRequest(s.deps, { entry, surgery, verdict: { outcome: "ready", attempt: 1, checks: checks(true), prUrl: url } });
  const r2 = await reportToPullRequest(s.deps, { entry, surgery, verdict: { outcome: "held", attempt: 1, checks: checks(false), prUrl: url, reasonForSurgeon: "x" } });
  assert.equal(r1.updated, true);
  assert.equal(r2.updated, true);
  assert.equal(s.warnings.length, 2);
});

for (const closeFails of [false, true]) {
  test(`reportOnce records closed ${!closeFails} on a held report`, async () => {
    const s = setup([], closeFails);
    const written: { data?: unknown }[] = [];
    const prUrl = "https://github.com/me/fork/pull/8";
    await reportOnce(s.deps, { entry, surgery, verdict: { outcome: "held", attempt: 1, checks: checks(false), prUrl } }, { write: (e) => written.push(e) });
    assert.deepEqual(written.map((e) => e.data), [{ outcome: "held", prUrl, closed: !closeFails }]);
  });
}

test("held verdict without a PR makes no github calls", async () => {
  const s = setup();
  const r = await reportToPullRequest(s.deps, { entry, surgery, verdict: { outcome: "held", attempt: 1, checks: checks(false), reasonForSurgeon: "x" } });
  assert.equal(r.updated, false);
  assert.equal(s.calls.length, 0);
});

for (const [outcome, heading] of [
  ["ready", "Tests passing with the flag on, before and after"],
  ["held", "Tests passing with the flag on before the change (not confirmed after it: Court held this pull request)"],
] as const) {
  test(`report body heading for ${outcome} verdict`, async () => {
    const s = setup();
    const verdict: CourtVerdict = { outcome, attempt: 1, checks: checks(outcome === "ready"), prUrl: "https://github.com/me/fork/pull/7" };
    await reportToPullRequest(s.deps, { entry, surgery, verdict });
    assert.ok((s.calls[0]!.arg.body as string).split("\n").includes(`## ${heading}`));
  });
}

test("sendBackLines is empty without send_back events", () => {
  assert.deepEqual(sendBackLines([], "x"), []);
});
