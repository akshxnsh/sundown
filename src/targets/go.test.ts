import test from "node:test";
import assert from "node:assert/strict";
import { createGoAdapter, goAdapter } from "./go.ts";
import { getAdapter } from "./index.ts";

test("getAdapter returns go and rejects unknown names", () => {
  assert.equal(getAdapter("go"), goAdapter);
  assert.throws(() => getAdapter("cobol"), /unknown adapter/);
  assert.throws(() => getAdapter("__proto__"), /unknown adapter/);
});

test("parseTestResults returns top-level passes only, deduplicated", () => {
  const out = "=== RUN TestA\n--- PASS: TestA (0s)\n--- PASS: TestB (0s)\n    --- PASS: TestB/sub (0s)\n--- FAIL: TestC (0s)\n--- PASS: TestA (0s)\r\n";
  assert.deepEqual(goAdapter.parseTestResults(out).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["TestA", "TestB"]);
  assert.deepEqual(goAdapter.parseTestFailures(out), ["TestC"]);
  assert.deepEqual(goAdapter.parseTestResults("ok  example/a\n"), []);
});

test("unitsFor maps go files to unique package dirs", () => {
  assert.deepEqual(
    goAdapter.unitsFor(["a/b/x.go", "a/b/y_test.go", "main.go", "README.md", "c\\z.go"]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [".", "./a/b", "./c"],
  );
});

test("workDir maps units relative to it and ignores files outside", () => {
  const a = createGoAdapter({ workDir: "server" });
  assert.deepEqual(
    a.unitsFor(["server/channels/app/x.go", "server/channels/app/x_test.go", "server/main.go", "webapp/y.go", "serverx/z.go", "server\\public\\model\\f.go"]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [".", "./channels/app", "./public/model"],
  );
});

test("workDir and setup wrap build and test in one sh -c string", () => {
  const a = createGoAdapter({ workDir: "server", setup: "go work init && go work use . ./public", build: ["go", "build", "./channels/..."] });
  const setup = "{ ( go work init && go work use . ./public ) || [ -f go.work ]; }";
  assert.deepEqual(a.buildCommand(), ["sh", "-c", `cd 'server' && ${setup} && 'go' 'build' './channels/...'`]);
  assert.deepEqual(a.testCommand({ units: ["./a"], names: ["T'x"] }), ["sh", "-c", `cd 'server' && ${setup} && 'go' 'test' './a' '-v' '-count=1' '-run' '^(T'\\''x)$'`]);
  const l = createGoAdapter({ workDir: "server", setup: ["go", "work", "init"] });
  assert.equal(l.buildCommand()[2], "cd 'server' && { ( 'go' 'work' 'init' ) || [ -f go.work ]; } && 'go' 'build' './...'");
  assert.deepEqual(createGoAdapter({ workDir: "server" }).buildCommand(), ["sh", "-c", "cd 'server' && 'go' 'build' './...'"]);
});

test("isTestFile and isGeneratedFile", () => {
  for (const p of ["a/x_test.go", "testdata/x.txt", "a/testdata/x.txt", "a\\x_test.go"]) assert.equal(goAdapter.isTestFile(p), true, p);
  for (const p of ["a/x.go", "a/mytestdata/x.txt", "README.md"]) assert.equal(goAdapter.isTestFile(p), false, p);
  assert.equal(goAdapter.isGeneratedFile("proto/x.pb.go"), true);
  assert.equal(goAdapter.isGeneratedFile("proto/x.go"), false);
});

test("commands", () => {
  assert.deepEqual(goAdapter.buildCommand(), ["go", "build", "./..."]);
  assert.deepEqual(goAdapter.testCommand({ units: ["./a", "./c"] }), ["go", "test", "./a", "./c"]);
  assert.deepEqual(
    goAdapter.testCommand({ units: ["./a"], names: ["TestA", "TestB"] }),
    ["go", "test", "./a", "-v", "-count=1", "-run", "^(TestA|TestB)$"],
  );
  assert.deepEqual(goAdapter.deadCodeCommand(["./a"]), ["staticcheck", "-checks", "U1000", "./a"]);
  assert.equal(goAdapter.regenerateCommand(), null);
  assert.deepEqual(createGoAdapter({ regenerateCommand: ["make", "gen-feature-toggles"] }).regenerateCommand(), ["make", "gen-feature-toggles"]);
  assert.match(goAdapter.forceFlagOnTests("my_flag"), /my_flag/);
});

test("SUNDOWN_GO_DOCKER overrides the container image", () => {
  const prev = process.env.SUNDOWN_GO_DOCKER;
  try {
    delete process.env.SUNDOWN_GO_DOCKER;
    assert.equal(createGoAdapter({ containerImage: "golang:1.22" }).containerImage, "golang:1.22");
    process.env.SUNDOWN_GO_DOCKER = "golang:1.27";
    assert.equal(createGoAdapter({ containerImage: "golang:1.22" }).containerImage, "golang:1.27");
    assert.equal(goAdapter.containerImage, "golang:1.27");
  } finally {
    if (prev === undefined) delete process.env.SUNDOWN_GO_DOCKER;
    else process.env.SUNDOWN_GO_DOCKER = prev;
  }
});
