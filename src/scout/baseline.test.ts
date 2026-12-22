import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GIT_BIN } from "../tools/bins.ts";
import { goAdapter } from "../targets/go.ts";
import { typescriptAdapter } from "../targets/typescript.ts";
import type { Runner, RunResult } from "../agents/court.ts";
import { recordBaseline } from "./baseline.ts";

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sundown-baseline-"));
  const git = (...a: string[]) => execFileSync(GIT_BIN, ["-C", dir, ...a], { stdio: "ignore", windowsHide: true });
  git("init", "-q");
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), t);
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return dir;
}

const fake = (r: RunResult, seen: string[][] = []): Runner => async (cmd) => {
  seen.push(cmd);
  return r;
};

const goFiles = { "internal/a/a.go": "package a // my_flag\n", "internal/b/b_test.go": "package b // my_flag\n", "README.md": "my_flag\n" };

test("go: passing and failing tests", async () => {
  const dir = repo(goFiles);
  try {
    const seen: string[][] = [];
    const out = "--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.00s)\nFAIL\n";
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 1, output: out }, seen) });
    assert.deepEqual(b.units.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["./internal/a", "./internal/b"]);
    assert.deepEqual([...b.passing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["./internal/a:TestA", "./internal/b:TestA"]);
    assert.deepEqual(b.failing, ["TestB"]);
    assert.equal(b.usable, true);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0]!.slice(0, 2), ["go", "test"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no read site: returns at once, runs no test", async () => {
  const dir = repo({ "internal/a/a.go": "package a // my_flag\n", "README.md": "my_flag\n" });
  try {
    const seen: string[][] = [];
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 0, output: "" }, seen) });
    assert.equal(b.usable, false);
    assert.equal(b.detail, "no read site in this repo");
    assert.equal(seen.length, 0);
    assert.equal(b.blastRadius, b.readSites.length + b.units.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Docker not available: says so, never that no test passed", async () => {
  const dir = repo(goFiles);
  try {
    const seen: string[][] = [];
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 1, output: "", infra: true }, seen) });
    assert.equal(b.usable, false);
    assert.equal(b.detail, "Docker was not available");
    assert.equal(seen.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blastRadius is read-site files plus units", async () => {
  const dir = repo(goFiles);
  try {
    const out = "--- PASS: TestA (0.00s)\nPASS\n";
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 0, output: out }) });
    assert.equal(b.blastRadius, b.readSites.length + b.units.length);
    assert.ok(b.blastRadius! > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readSites: registry+generated+csv only is empty; one source file counts", async () => {
  const only = repo({ "reg/registry.go": "package reg // my_flag\n", "proto/x.pb.go": "// my_flag\n", "data/flags.csv": "my_flag\n" });
  const one = repo({ "reg/registry.go": "package reg // my_flag\n", "pkg/use.go": "package pkg // my_flag\n", "docs/a.txt": "my_flag\n" });
  try {
    const r = fake({ exitCode: 0, output: "" });
    const a = await recordBaseline({ repoDir: only, flag: "my_flag", flagFile: "reg/registry.go", adapter: goAdapter, runner: r });
    assert.deepEqual(a.readSites, []);
    const b = await recordBaseline({ repoDir: one, flag: "my_flag", flagFile: "reg/registry.go", adapter: goAdapter, runner: r });
    assert.deepEqual(b.readSites, ["pkg/use.go"]);
  } finally {
    rmSync(only, { recursive: true, force: true });
    rmSync(one, { recursive: true, force: true });
  }
});

test("readSites: files matching configured generatedPaths are not read sites", async () => {
  const d = repo({ "reg/registry.go": "package reg // my_flag\n", "pkg/toggles_gen.go": "package pkg // my_flag\n", "data/flags.csv": "my_flag\n" });
  try {
    const r = fake({ exitCode: 0, output: "" });
    const a = await recordBaseline({ repoDir: d, flag: "my_flag", flagFile: "reg/registry.go", adapter: goAdapter, runner: r });
    assert.deepEqual(a.readSites, ["pkg/toggles_gen.go"]);
    const b = await recordBaseline({ repoDir: d, flag: "my_flag", flagFile: "reg/registry.go", adapter: goAdapter, generatedPaths: ["pkg/*_gen.go"], runner: r });
    assert.deepEqual(b.readSites, []);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("go: baseline runs verbose so PASS lines appear", async () => {
  const dir = repo(goFiles);
  try {
    const seen: string[][] = [];
    const runner: Runner = async (cmd) => {
      seen.push(cmd);
      const verbose = cmd.includes("-v");
      return { exitCode: 0, output: verbose ? "=== RUN   TestA\n--- PASS: TestA (0.00s)\nPASS\n" : "ok  \texample/a\t0.01s\n" };
    };
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner });
    assert.ok(seen[0]!.includes("-v") && seen[0]!.includes("-count=1"));
    assert.ok(b.passing.every((p) => /^\.\/internal\/[ab]:TestA$/.test(p)));
    assert.equal(b.usable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("typescript: canned jest output", async () => {
  const dir = repo({ "src/x.ts": "export const f = 'my_flag';\n", "src/x.test.ts": "// my_flag\n" });
  try {
    const out = "  ✓ renders (3 ms)\n  ✕ breaks (1 ms)\n";
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "src/x.ts", adapter: typescriptAdapter, runner: fake({ exitCode: 1, output: out }) });
    assert.deepEqual([...b.passing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), b.units.map((u) => `${u}:renders`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    assert.deepEqual(b.failing, ["breaks"]);
    assert.equal(b.usable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two units run one at a time and entries are <unit>:<name>", async () => {
  const dir = repo(goFiles);
  try {
    const seen: string[][] = [];
    const runner: Runner = async (cmd) => {
      seen.push(cmd);
      return { exitCode: 0, output: cmd.includes("./internal/a") ? "--- PASS: TestA (0s)\n" : "--- PASS: TestB (0s)\n" };
    };
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner });
    assert.equal(seen.length, 2);
    assert.deepEqual([...b.passing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["./internal/a:TestA", "./internal/b:TestB"]);
    assert.equal(b.usable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("caps units at 6 and passing at 30", async () => {
  const files: Record<string, string> = { "internal/a/a.go": "package a // my_flag\n" };
  for (const n of ["b", "c", "d", "e", "f", "g", "h"]) files[`internal/${n}/x_test.go`] = "package x // my_flag\n";
  const dir = repo(files);
  try {
    let calls = 0;
    const runner: Runner = async () => {
      calls++;
      return { exitCode: 0, output: Array.from({ length: 10 }, (_, i) => `--- PASS: Test${calls}_${i} (0s)\n`).join("") };
    };
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner });
    assert.equal(calls, 6);
    assert.equal(b.passing.length, 30);
    assert.match(b.detail, /2 unit\(s\) skipped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no tests ran is not usable", async () => {
  const dir = repo(goFiles);
  try {
    const b = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 0, output: "testing: warning: no tests to run\n" }) });
    assert.equal(b.usable, false);
    assert.match(b.detail, /no tests ran/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all failing and timed out are not usable", async () => {
  const dir = repo(goFiles);
  try {
    const failing = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: 1, output: "--- FAIL: TestB (0.00s)\n" }) });
    assert.equal(failing.usable, false);
    assert.deepEqual(failing.failing, ["TestB"]);
    const slow = await recordBaseline({ repoDir: dir, flag: "my_flag", flagFile: "internal/a/a.go", adapter: goAdapter, runner: fake({ exitCode: null, output: "--- PASS: TestA\n", timedOut: true }) });
    assert.equal(slow.usable, false);
    assert.match(slow.detail, /timed out/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects an unsafe flag name", async () => {
  await assert.rejects(recordBaseline({ repoDir: ".", flag: "--bad flag", flagFile: "a.go", adapter: goAdapter, runner: fake({ exitCode: 0, output: "" }) }));
});
