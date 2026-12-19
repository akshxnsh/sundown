import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runOpenPr } from "./openpr.ts";
import type { OpenPrDeps } from "./openpr.ts";
import type { Check } from "../agents/court.ts";
import type { Sonar } from "../tools/sonar.ts";

const root = resolve(mkdtempSync(join(tmpdir(), "sundown-openpr-")));
mkdirSync(join(root, "repo"));
process.env.SUNDOWN_WORKSPACE_ROOT = root;
const targetsFile = join(root, "targets.yml");
writeFileSync(
  targetsFile,
  [
    "demo:",
    "  repo: akshxnsh/demo",
    "  adapter: go",
    "  localDir: repo",
    "  container:",
    "  flagDiscovery:",
    "    globs:",
    "      - \"flags.go\"",
    "    onByDefault: x",
    "    ageSource: git log",
    "",
  ].join("\n"),
);

const argv = [
  "--target", "demo", "--targets-file", targetsFile, "--repo-dir", join(root, "repo"),
  "--flag", "my_flag", "--flag-file", "flags.go", "--evidence", "on for all", "--baseline", "./a:TestX,./a:TestY",
];

const pass = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });

function setup(checks123: Check[], keys: string[] = []) {
  const cmds: string[][] = [];
  const calls = { leftovers: 0 };
  const deps: OpenPrDeps = {
    run: async (cmd) => {
      cmds.push(cmd);
      const s = cmd.join(" ");
      if (s.includes("remote get-url")) return { code: 0, stdout: "https://github.com/akshxnsh/demo.git\n", stderr: "" };
      if (s.includes("diff --numstat")) return { code: 0, stdout: "2\t5\tflags.go\n", stderr: "" };
      if (s.includes("rev-parse")) return { code: 0, stdout: "abc123\n", stderr: "" };
      if (s.includes("pr list")) return { code: 0, stdout: "[]", stderr: "" };
      if (s.includes("pr create")) return { code: 0, stdout: "https://github.com/akshxnsh/demo/pull/7\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    runChecks123: async () => checks123,
    checkBranchBoundaries: async () => ({ check: pass("boundaries"), surgeonRef: "sundown/my_flag" }),
    checkLeftovers: async () => {
      calls.leftovers++;
      return pass("leftovers");
    },
    makeSonar: (o) => {
      keys.push(o.projectKey);
      return ({
        waitForGate: async () => ({ status: "OK", conditions: [] }),
        getPullRequestIssues: async () => [],
        getPullRequestGate: async () => ({ status: "OK", conditions: [] }),
      }) as Sonar;
    },
    runsRoot: join(root, "runs"),
    now: () => new Date("2026-01-02T03:04:05Z"),
  };
  return { deps, cmds, calls };
}

test("all checks pass: pushes, opens the PR, prints verdict ready", async () => {
  const { deps, cmds } = setup([pass("boundaries"), pass("build"), pass("behaviour")]);
  const out: string[] = [];
  const code = await runOpenPr(argv, deps, (l) => out.push(l));
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.deepEqual(JSON.parse(out[0]!), {
    prNumber: 7,
    prUrl: "https://github.com/akshxnsh/demo/pull/7",
    sonarStatus: "OK",
    sonarIssueKeys: [],
    verdict: { status: "ready", reason: "" },
  });
  assert.ok(cmds.some((c) => c.includes("push") && c.includes("sundown/my_flag")));
  assert.ok(cmds.some((c) => c.includes("create")));
});

test("default target: title and branch unchanged, no labels added", async () => {
  const { deps, cmds } = setup([pass("boundaries"), pass("build"), pass("behaviour")]);
  await runOpenPr(argv, deps, () => {});
  const create = cmds.find((c) => c.includes("create"))!;
  assert.equal(create[create.indexOf("--title") + 1], "Remove feature flag my_flag");
  assert.equal(create[create.indexOf("--head") + 1], "sundown/my_flag");
  assert.equal(cmds.some((c) => c.includes("--add-label")), false);
});

test("Grafana title, custom prefix and extra labels from the target's pr config", async () => {
  const file = join(root, "targets-pr.yml");
  writeFileSync(file, readFileSync(targetsFile, "utf8") + "  pr:\n    titleTemplate: '{area}: Remove {flag} feature toggle'\n    branchPrefix: team/x/\n    labels:\n      - cleanup\n      - no-such-label\n");
  const { deps, cmds } = setup([pass("boundaries"), pass("build"), pass("behaviour")]);
  const run = deps.run;
  deps.run = async (cmd) => (cmd.includes("--add-label") && cmd.includes("no-such-label") ? (cmds.push(cmd), { code: 1, stdout: "", stderr: "label not found" }) : run(cmd));
  const code = await runOpenPr(argv.map((x) => (x === targetsFile ? file : x)), deps, () => {});
  assert.equal(code, 0);
  const create = cmds.find((c) => c.includes("create"))!;
  assert.equal(create[create.indexOf("--title") + 1], "Feature toggles: Remove my_flag feature toggle");
  assert.equal(create[create.indexOf("--head") + 1], "team/x/my_flag");
  assert.ok(cmds.some((c) => c.includes("push") && c.includes("team/x/my_flag")));
  const labels = cmds.filter((c) => c.includes("--add-label")).map((c) => c[c.indexOf("--add-label") + 1]);
  assert.deepEqual(labels, ["cleanup", "no-such-label"]);
});

test("sonar project key comes from the target, not the environment", async () => {
  process.env.SONAR_PROJECT_KEY = "wrong_env_key";
  try {
    const keys: string[] = [];
    const { deps } = setup([pass("boundaries"), pass("build"), pass("behaviour")], keys);
    await runOpenPr(argv, deps, () => {});
    assert.deepEqual(keys, ["akshxnsh_demo"]);
  } finally {
    delete process.env.SONAR_PROJECT_KEY;
  }
});

test("check 3 fails: prints ok:false, never pushes or opens a PR", async () => {
  const bad: Check = { name: "behaviour", passed: false, detail: "TestX failed" };
  const { deps, cmds, calls } = setup([pass("boundaries"), pass("build"), bad]);
  const out: string[] = [];
  const code = await runOpenPr(argv, deps, (l) => out.push(l));
  assert.equal(code, 1);
  const j = JSON.parse(out[0]!);
  assert.equal(j.ok, false);
  assert.deepEqual(j.checks[2], { name: "behaviour", passed: false, detail: "TestX failed" });
  assert.equal(calls.leftovers, 0);
  assert.equal(cmds.some((c) => c.includes("push") || c.includes("pr")), false);
});
