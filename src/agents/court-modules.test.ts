import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrBody, checkBehaviour, checkLeftovers, type Runner } from "./court.ts";
import { verdictLogData } from "./courtLoop.ts";
import { createGoAdapter, goAdapter } from "../targets/go.ts";
import { recordBaseline } from "../scout/baseline.ts";
import { buildNightJson } from "../report/nightJson.ts";
import { renderReport } from "../report/render.ts";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}

/** A root module plus a nested one in test/e2e, optionally listed in go.work. */
function makeRepo(goWork?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "court-mod-"));
  put(dir, "go.mod", "module example.com/t\n\ngo 1.22\n");
  put(dir, "pkg/a.go", "package pkg // my_flag\n");
  put(dir, "test/e2e/go.mod", "module example.com/t/e2e\n\ngo 1.22\n");
  put(dir, "test/e2e/suite/serving/s.go", "package serving // my_flag\n");
  if (goWork) put(dir, "go.work", goWork);
  return dir;
}

const NESTED = "./test/e2e/suite/serving";
const BARE = "?   \texample.com/t/e2e/suite/serving\t[no test files]\n";
const inModule = (words: string) => ["sh", "-c", `cd 'test/e2e' && 'env' 'GOWORK=off' ${words}`];

function recorder(seen: string[][], result: (cmd: string[]) => { exitCode: number; output: string }): Runner {
  return async (cmd) => {
    seen.push(cmd);
    return result(cmd);
  };
}
const passing = (cmd: string[]) => ({ exitCode: 0, output: cmd.join(" ").includes("-run") ? "--- PASS: TestA (0s)\n" : BARE });

test("a nested module's units run from inside it; root units run as before", async () => {
  const dir = makeRepo();
  const seen: string[][] = [];
  const c = await checkBehaviour({ repoDir: dir, baselineTests: [`${NESTED}:TestA`, "./pkg:TestA"], units: ["./pkg", NESTED], runner: recorder(seen, passing) });
  assert.equal(c.passed, true, c.detail);
  assert.deepEqual(seen, [
    inModule("'go' 'test' './suite/serving' '-v' '-count=1' '-run' '^(TestA)$'"),
    ["go", "test", "./pkg", "-v", "-count=1", "-run", "^(TestA)$"],
    ["go", "test", "./pkg"],
    inModule("'go' 'test' './suite/serving'"),
  ]);
  assert.deepEqual(c.untested, ["test/e2e/suite/serving"]);
  assert.match(c.detail, /compiled, no tests there: test\/e2e\/suite\/serving/);
});

test("a module listed in go.work runs from the root, unchanged", async () => {
  for (const work of ["go 1.22\n\nuse (\n\t.\n\t./test/e2e // e2e\n)\n", "go 1.22\nuse ./test/e2e/\n"]) {
    const seen: string[][] = [];
    await checkBehaviour({ repoDir: makeRepo(work), baselineTests: [], units: ["./pkg", NESTED], runner: recorder(seen, passing) });
    assert.deepEqual(seen, [["go", "test", "./pkg", NESTED]]);
  }
});

test("a configured workDir or setup has no module grouping", () => {
  assert.equal(createGoAdapter({ workDir: "server" }).moduleRuns, undefined);
  assert.equal(createGoAdapter({ setup: "true" }).moduleRuns, undefined);
});

test("a failing nested run still fails the check", async () => {
  const runner: Runner = async (cmd) => (cmd[0] === "sh" ? { exitCode: 1, output: "# build\nundefined: x\n" } : { exitCode: 0, output: "" });
  const c = await checkBehaviour({ repoDir: makeRepo(), baselineTests: [], units: ["./pkg", NESTED], runner });
  assert.equal(c.passed, false);
  assert.match(c.detail, /undefined: x/);
});

test("baseline runs inside the module and keeps repo-relative names", async () => {
  const dir = makeRepo();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  const seen: string[][] = [];
  const b = await recordBaseline({
    repoDir: dir, flag: "my_flag", flagFile: "test/e2e/suite/serving/s.go", adapter: goAdapter,
    runner: recorder(seen, () => ({ exitCode: 0, output: "--- PASS: TestA (0s)\n" })),
  });
  assert.deepEqual(seen, [
    ["go", "test", "./pkg", "-v", "-count=1"],
    inModule("'go' 'test' './suite/serving' '-v' '-count=1'"),
  ]);
  assert.deepEqual(b.passing, ["./pkg:TestA", `${NESTED}:TestA`]);
});

test("leftovers: nested finding paths get the module dir, on the branch and on the base", async () => {
  const dir = makeRepo();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feat");
  put(dir, "test/e2e/suite/serving/s.go", "package serving\n");
  git(dir, "commit", "-q", "-am", "edit");
  const o = { repoDir: dir, baseRef: "main", branch: "feat" };
  const finding = "suite/serving/s.go:3:6: func helper is unused\n";

  const seen: string[][] = [];
  const fresh = await checkLeftovers({ ...o, runner: async (cmd, opts) => {
    seen.push(cmd);
    return { exitCode: 1, output: opts.cwd === dir ? finding : "" };
  } });
  assert.equal(fresh.detail, "test/e2e/suite/serving/s.go:3 func helper is unused");
  assert.deepEqual(seen, Array(2).fill(inModule("'staticcheck' '-checks' 'U1000' './suite/serving'")));

  const old = await checkLeftovers({ ...o, runner: async () => ({ exitCode: 1, output: finding }) });
  assert.equal(old.passed, true, old.detail);
});

test("leftovers: a module that is new on the branch has no base findings and no base run", async () => {
  const dir = makeRepo();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "go.mod", "pkg");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feat");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "e2e");
  let runs = 0;
  const c = await checkLeftovers({ repoDir: dir, baseRef: "main", branch: "feat", runner: async () => {
    runs++;
    return { exitCode: 1, output: "suite/serving/s.go:1:1: x unused\n" };
  } });
  assert.equal(c.passed, false);
  assert.equal(runs, 1);
});

test("PR body gives one test line per module, with the cd", () => {
  const body = buildPrBody({
    flag: "my_flag", evidence: [], filesChanged: [], linesRemoved: 1, linesAdded: 0, testsKept: [], testsChanged: [],
    gate: "pending", retries: 0, tirionSessionId: "s",
    review: { adapter: goAdapter, repoDir: makeRepo(), changedPaths: ["pkg/a.go", "test/e2e/suite/serving/s.go"] },
  });
  assert.ok(body.includes("- Run the tests: `go test ./pkg`\n- Run the tests: `cd test/e2e && GOWORK=off go test ./suite/serving`"), body);
});

test("the untested units reach the verdict log and the Morning Report's Tests row", () => {
  const data = verdictLogData({ outcome: "ready", attempt: 1, checks: [{ name: "behaviour", passed: true, detail: "ok", untested: ["test/e2e/suite/serving"] }] });
  assert.deepEqual(data.untested, ["test/e2e/suite/serving"]);
  const night = buildNightJson([{ line: 1, event: { ts: "2026-01-01T00:00:00.000Z", runId: "r", agent: "court", event: "court_verdict", flag: "f", data } }]);
  assert.deepEqual(night.flags[0]!.untested, ["test/e2e/suite/serving"]);
  const html = renderReport(night, readFileSync(new URL("../report/report-template.html", import.meta.url), "utf8"));
  assert.ok(html.includes("no tests in test/e2e/suite/serving (compiled only)"));
});
