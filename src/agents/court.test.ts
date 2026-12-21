import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBehaviour,
  checkBoundaries,
  checkBuild,
  buildPrBody,
  runChecks123,
  touchedPackages,
  type Runner,
} from "./court.ts";
import { fakeAdapter } from "../targets/fake.ts";
import type { TargetAdapter } from "../targets/adapter.ts";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

const ADD_OK = `package calc\n\nfunc Add(a, b int) int { return a + b }\n`;
const ADD_BAD = `package calc\n\nfunc Add(a, b int) int { return a - b }\n`;
const ADD_NOCOMPILE = `package calc\n\nfunc Add(a, b int) int { return a + c }\n`;
const TEST_SRC = `package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("bad")\n\t}\n}\n`;

// main (good) plus branches: src-only, src+test, test-only, nocompile, broken behaviour.
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "court-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "go.mod", "module example.com/t\n\ngo 1.22\n");
  put(dir, "calc/calc.go", ADD_OK);
  put(dir, "calc/calc_test.go", TEST_SRC);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");

  const branch = (name: string, edit: () => void) => {
    git(dir, "checkout", "-q", "-b", name, "main");
    edit();
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", name);
  };
  branch("good", () => put(dir, "calc/calc.go", ADD_OK + "\n// extra\n"));
  branch("mixed", () => {
    put(dir, "calc/calc.go", ADD_OK + "\n// extra\n");
    put(dir, "calc/calc_test.go", TEST_SRC + "\n// extra\n");
  });
  branch("testonly", () => put(dir, "calc/calc_test.go", TEST_SRC + "\n// extra\n"));
  branch("testdata", () => put(dir, "calc/testdata/x.txt", "x"));
  branch("nocompile", () => put(dir, "calc/calc.go", ADD_NOCOMPILE));
  branch("broken", () => put(dir, "calc/calc.go", ADD_BAD));
  git(dir, "checkout", "-q", "main");
  return dir;
}

const dir = makeRepo();
const base = { repoDir: dir, baseRef: "main" };
const checkout = (b: string) => git(dir, "checkout", "-q", b);

test("surgeon editing only non-test files passes boundaries", async () => {
  const c = await checkBoundaries({ ...base, branch: "good", role: "surgeon" });
  assert.equal(c.name, "boundaries");
  assert.equal(c.passed, true, c.detail);
});

test("test edits fail boundaries for surgeon; testMedic only passes for test-only edits", async () => {
  const s = await checkBoundaries({ ...base, branch: "mixed", role: "surgeon" });
  assert.equal(s.passed, false);
  assert.match(s.detail, /calc\/calc_test\.go/);
  assert.doesNotMatch(s.detail, /calc\/calc\.go(?!_)/);

  const td = await checkBoundaries({ ...base, branch: "testdata", role: "surgeon" });
  assert.equal(td.passed, false);
  assert.match(td.detail, /testdata\/x\.txt/);

  const mixed = await checkBoundaries({ ...base, branch: "mixed", role: "testMedic" });
  assert.equal(mixed.passed, false);
  assert.match(mixed.detail, /calc\/calc\.go/);

  const only = await checkBoundaries({ ...base, branch: "testonly", role: "testMedic" });
  assert.equal(only.passed, true, only.detail);
});

test("empty diff fails with 'no changes'", async () => {
  const c = await checkBoundaries({ ...base, branch: "main", role: "surgeon" });
  assert.equal(c.passed, false);
  assert.match(c.detail, /no changes/);
});

test("build passes on good branch, fails on non-compiling branch", async () => {
  checkout("good");
  assert.equal((await checkBuild({ repoDir: dir })).passed, true);
  checkout("nocompile");
  const bad = await checkBuild({ repoDir: dir });
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /undefined: c/);
  checkout("main");
});

test("build detail keeps the first 25 and last 25 lines", async () => {
  const runner: Runner = async () => ({
    exitCode: 1,
    output: Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n"),
  });
  const c = await checkBuild({ repoDir: dir, runner });
  const lines = c.detail.split("\n");
  assert.equal(lines.length, 51);
  assert.equal(lines[0], "line0");
  assert.equal(lines[24], "line24");
  assert.equal(lines[25], "[... cut ...]");
  assert.equal(lines[26], "line75");
  assert.equal(lines[50], "line99");
});

test("behaviour passes on good branch, fails naming the test on broken branch", async () => {
  const opts = { repoDir: dir, baselineTests: ["./calc:TestAdd"], touchedPackages: ["./calc"] };
  checkout("good");
  const ok = await checkBehaviour(opts);
  assert.equal(ok.passed, true, ok.detail);
  checkout("broken");
  const bad = await checkBehaviour(opts);
  assert.equal(bad.passed, false);
  assert.match(bad.detail, /TestAdd/);
  checkout("main");
});

test("behaviour builds the right commands via a fake runner", async () => {
  const seen: string[][] = [];
  const runner: Runner = async (cmd) => {
    seen.push(cmd);
    return { exitCode: 0, output: cmd.includes("-run") ? "--- PASS: TestA (0s)\n--- PASS: TestB (0s)\n--- PASS: TestC (0s)\n" : "" };
  };
  const c = await checkBehaviour({
    repoDir: dir,
    baselineTests: ["./a:TestA", "./a:TestB", "./b:TestC"],
    touchedPackages: ["./a", "./c"],
    runner,
  });
  assert.equal(c.passed, true);
  assert.deepEqual(seen, [
    ["go", "test", "./a", "-v", "-count=1", "-run", "^(TestA|TestB)$"],
    ["go", "test", "./b", "-v", "-count=1", "-run", "^(TestC)$"],
    ["go", "test", "./a", "./c"],
  ]);
});

const oneBaseline = { repoDir: dir, baselineTests: ["./a:TestA", "./a:TestB/sub"], touchedPackages: [] as string[] };

test("behaviour passes when every baseline test has a top-level PASS (subtest parent counts)", async () => {
  const runner: Runner = async () => ({
    exitCode: 0,
    output: "=== RUN TestA\n--- PASS: TestA (0s)\n--- PASS: TestB (0s)\n    --- PASS: TestB/sub (0s)\n",
  });
  const c = await checkBehaviour({ ...oneBaseline, runner });
  assert.equal(c.passed, true, c.detail);
});

test("behaviour fails when one baseline test did not run", async () => {
  const runner: Runner = async () => ({ exitCode: 0, output: "--- PASS: TestA (0s)\nok  example/a\n" });
  const c = await checkBehaviour({ ...oneBaseline, runner });
  assert.equal(c.passed, false);
  assert.match(c.detail, /baseline test TestB did not run/);
  assert.doesNotMatch(c.detail, /baseline test TestA did not run/);
});

test("behaviour fails when no tests ran", async () => {
  const runner: Runner = async () => ({ exitCode: 0, output: "testing: warning: no tests to run\nok  example/a\n" });
  const c = await checkBehaviour({ ...oneBaseline, runner });
  assert.equal(c.passed, false);
  assert.match(c.detail, /no tests to run/);
  assert.match(c.detail, /baseline test TestA did not run/);
});

test("behaviour failure lists test names first, then the first message of each (go style)", async () => {
  const runner: Runner = async () => ({
    exitCode: 1,
    output: ["--- FAIL: TestX (0.00s)", "    x_test.go:10: got 1 want 2", "    x_test.go:11: second", "--- FAIL: TestY (0.00s)", "    y_test.go:5: boom", "FAIL"].join("\n"),
  });
  const c = await checkBehaviour({ repoDir: dir, baselineTests: [], units: ["./a"], runner });
  assert.equal(c.passed, false);
  assert.match(c.detail, /^failing tests: TestX \(touched units\), TestY \(touched units\)\n/);
  const iX = c.detail.indexOf("got 1 want 2");
  const iY = c.detail.indexOf("boom");
  assert.ok(iX > 0 && iY > iX, c.detail);
});

test("behaviour failure lists test names first, then the first message of each (node style)", async () => {
  const nodeAdapter: TargetAdapter = {
    ...fakeAdapter,
    testCommand: () => ["node", "--test"],
    parseTestFailures: (out) => [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]!),
  };
  const runner: Runner = async () => ({
    exitCode: 1,
    output: ["ok 1 - fine", "not ok 2 - alpha", "  ---", "  error: 'alpha exploded'", "  ...", "not ok 3 - beta", "  ---", "  error: 'beta exploded'", "  ..."].join("\n"),
  });
  const c = await checkBehaviour({ repoDir: dir, baselineTests: [], units: ["u"], runner, adapter: nodeAdapter });
  assert.equal(c.passed, false);
  assert.match(c.detail, /^failing tests: alpha \(touched units\), beta \(touched units\)\n/);
  const iA = c.detail.indexOf("alpha exploded");
  const iB = c.detail.indexOf("beta exploded");
  assert.ok(iA > 0 && iB > iA, c.detail);
});

test("touchedPackages maps go files to unique package dirs", () => {
  assert.deepEqual(
    touchedPackages(["a/b/x.go", "a/b/y_test.go", "main.go", "README.md", "c/z.go"]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [".", "./a/b", "./c"],
  );
});

test("runChecks123 passes on good branch and stops at the first failure", async () => {
  const baseline = ["./calc:TestAdd"];
  checkout("good");
  const good = await runChecks123({ ...base, branch: "good", role: "surgeon", baselineTests: baseline });
  assert.deepEqual(good.map((c) => [c.name, c.passed]), [["boundaries", true], ["build", true], ["behaviour", true]]);

  const b1 = await runChecks123({ ...base, branch: "mixed", role: "surgeon", baselineTests: baseline });
  assert.deepEqual(b1.map((c) => c.name), ["boundaries"]);

  checkout("nocompile");
  const b2 = await runChecks123({ ...base, branch: "nocompile", role: "surgeon", baselineTests: baseline });
  assert.deepEqual(b2.map((c) => [c.name, c.passed]), [["boundaries", true], ["build", false]]);

  checkout("broken");
  const b3 = await runChecks123({ ...base, branch: "broken", role: "surgeon", baselineTests: baseline });
  assert.deepEqual(b3.map((c) => [c.name, c.passed]), [["boundaries", true], ["build", true], ["behaviour", false]]);
  checkout("main");
});

const prBodyBase = {
  flag: "FeatX", evidence: ["flags.go:10"], filesChanged: ["a.go"], linesRemoved: 1, linesAdded: 1,
  testsKept: ["TestA"], testsChanged: [], gate: "OK", retries: 0, tirionSessionId: "s",
};
for (const [outcome, heading] of [
  ["ready", "Tests passing with the flag on, before and after"],
  ["held", "Tests passing with the flag on before the change (not confirmed after it: Court held this pull request)"],
  ["pending", "Tests passing with the flag on before the change (Court has not finished)"],
  [undefined, "Tests passing with the flag on before the change (Court has not finished)"],
] as const) {
  test(`buildPrBody tests heading for outcome ${outcome ?? "missing"}`, () => {
    const body = buildPrBody({ ...prBodyBase, ...(outcome ? { outcome } : {}) });
    assert.ok(body.split("\n").includes(`## ${heading}`));
  });
}
