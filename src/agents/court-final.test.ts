import test from "node:test";
import assert from "node:assert/strict";
import { goAdapter } from "../targets/go.ts";
import { buildPrBody, checkSonar, decideVerdict, type Check } from "./court.ts";
import type { Gate, Sonar } from "../tools/sonar.ts";

function fakeSonar(gate: Gate, issues: any[] = []): Sonar {
  return { waitForGate: async () => gate, getPullRequestGate: async () => gate, getPullRequestIssues: async () => issues } as Sonar;
}

test("checkSonar passes only on OK", async () => {
  const c = await checkSonar({ sonar: fakeSonar({ status: "OK", conditions: [] }), prNumber: 1, headSha: "s" });
  assert.equal(c.name, "sonar");
  assert.equal(c.passed, true);
});

test("checkSonar waits 1200s by default and honours an explicit timeout", async () => {
  const seen: (number | undefined)[] = [];
  const sonar = { waitForGate: async (_n: number, w: { timeoutSec?: number }) => { seen.push(w.timeoutSec); return { status: "UNAVAILABLE", conditions: [], timedOut: true }; }, getPullRequestIssues: async () => [] } as unknown as Sonar;
  const c = await checkSonar({ sonar, prNumber: 1, headSha: "s" });
  await checkSonar({ sonar, prNumber: 1, headSha: "s", timeoutSec: 30 });
  assert.deepEqual(seen, [1200, 30]);
  assert.equal(c.infra, true);
  assert.equal(c.sonarStatus, "UNAVAILABLE");
  assert.equal(c.timedOut, true);
});

test("checkSonar ERROR lists conditions and issues", async () => {
  const c = await checkSonar({
    sonar: fakeSonar(
      { status: "ERROR", conditions: [{ metric: "new_bugs", status: "ERROR", actual: "2" }, { metric: "ok_one", status: "OK" }] },
      [{ key: "K1", message: "null deref" }, { key: "K2", message: "dead code" }],
    ),
    prNumber: 1,
    headSha: "s",
  });
  assert.equal(c.passed, false);
  assert.deepEqual(c.sonarIssueKeys, ["K1", "K2"]);
  assert.match(c.detail, /new_bugs/);
  assert.doesNotMatch(c.detail, /ok_one/);
  assert.match(c.detail, /K1: null deref/);
});

test("checkSonar PENDING after timeout fails with no gate result", async () => {
  const c = await checkSonar({ sonar: fakeSonar({ status: "PENDING", conditions: [], timedOut: true }), prNumber: 1, headSha: "s", timeoutSec: 1 });
  assert.equal(c.passed, false);
  assert.equal(c.infra, true);
  assert.equal(c.detail, "no gate result");
});

test("decideVerdict holds when every failure is infra", () => {
  const infra: Check = { name: "sonar", passed: false, detail: "no gate result", infra: true };
  const v = decideVerdict({ checks: [{ name: "build", passed: true, detail: "ok" }, infra], attempt: 1 });
  assert.equal(v.outcome, "held");
  assert.equal(v.reasonForSurgeon, "SonarQube result unavailable");
});

test("buildPrBody contains every section", () => {
  const body = buildPrBody({
    flag: "FeatX", evidence: ["flags.go:10"], filesChanged: ["a.go", "b.go"], linesRemoved: 40, linesAdded: 3,
    testsKept: ["./a:TestA"], testsChanged: ["a_test.go"], gate: "OK", retries: 1, tirionSessionId: "sess-1",
  });
  assert.match(body.split("\n")[0]!, /never merges.*person must review/i);
  for (const s of ["FeatX", "flags.go:10", "a.go", "b.go", "removed: 40", "added: 3", "./a:TestA", "a_test.go", "OK", "sess-1"]) {
    assert.ok(body.includes(s), s);
  }
});

const base = {
  flag: "FeatX", evidence: ["flags.go:10"], filesChanged: [], linesRemoved: 1, linesAdded: 0,
  testsKept: [], testsChanged: [], gate: "OK", retries: 0, tirionSessionId: "s",
};

test("buildPrBody: no review facts, no section, no marker", () => {
  const body = buildPrBody(base);
  assert.ok(!body.includes("How to review"));
  assert.ok(!body.includes("<!-- sundown:"));
});

test("buildPrBody: How to review lists only facts that exist", () => {
  const review = { adapter: goAdapter, changedPaths: ["flags.go", "pkg/use.go", "x.pb.go", "pkg/use_test.go"] };
  const body = buildPrBody({ ...base, review });
  assert.match(body, /## How to review\n\n- Read sites removed: 1 \(`pkg\/use\.go`\)/);
  assert.match(body, /- Generated files regenerated: `x\.pb\.go`/);
  assert.match(body, /- Test files changed: `pkg\/use_test\.go`/);
  assert.ok(body.includes(`- Run the tests: \`${goAdapter.testCommand({ units: goAdapter.unitsFor(review.changedPaths) }).join(" ")}\``));
  assert.ok(!body.includes("on by default"));
  const only = buildPrBody({ ...base, review: { adapter: goAdapter, changedPaths: ["flags.go"] } });
  assert.ok(!only.includes("Read sites") && !only.includes("Generated files") && !only.includes("Test files changed"));
});

test("buildPrBody: on-by-default line needs matching evidence", () => {
  const line = "This flag was on by default, so behaviour on the default path is unchanged by construction; the off path is deleted.";
  const review = { adapter: goAdapter, changedPaths: ["flags.go"] };
  assert.ok(buildPrBody({ ...base, evidence: ["flags.go:10", "on by default"], review }).includes(line));
  assert.ok(!buildPrBody({ ...base, review }).includes(line));
});

test("buildPrBody: footer then marker last, marker once, rest unchanged", () => {
  const plain = buildPrBody(base);
  const body = buildPrBody({ ...base, bodyFooter: "See docs", runId: "run-12345" });
  const marker = "<!-- sundown: flag=FeatX run=run-12345 -->";
  assert.equal(body.split(marker).length, 2);
  assert.ok(body.endsWith(`See docs\n\n${marker}\n`));
  assert.ok(body.startsWith(plain));
  assert.throws(() => buildPrBody({ ...base, flag: "a-b", runId: "run-12345" }));
});

const pass: Check = { name: "build", passed: true, detail: "ok" };
const bad: Check = { name: "sonar", passed: false, detail: "gate ERROR", sonarIssueKeys: ["K9"] };

test("decideVerdict ready when all pass", () => {
  const v = decideVerdict({ checks: [pass], attempt: 1 });
  assert.equal(v.outcome, "ready");
  assert.equal(v.reasonForSurgeon, undefined);
});

test("decideVerdict retry carries a concrete reason", () => {
  const v = decideVerdict({ checks: [pass, bad], attempt: 2 });
  assert.equal(v.outcome, "retry");
  assert.match(v.reasonForSurgeon!, /sonar/);
  assert.match(v.reasonForSurgeon!, /gate ERROR/);
  assert.match(v.reasonForSurgeon!, /K9/);
});

test("decideVerdict held after retries are used up", () => {
  assert.equal(decideVerdict({ checks: [bad], attempt: 3 }).outcome, "held");
  assert.equal(decideVerdict({ checks: [bad], attempt: 2, maxRetries: 1 }).outcome, "held");
});
