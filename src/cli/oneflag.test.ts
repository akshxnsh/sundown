import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseOneFlagArgs } from "./oneflag.ts";

const root = resolve(mkdtempSync(join(tmpdir(), "sundown-root-")));
mkdirSync(join(root, "g"));
process.env.SUNDOWN_WORKSPACE_ROOT = root;
const repoPath = join(root, "g");

const base = [
  "--repo-dir", repoPath, "--repo", "gitaly", "--flag", "ref_iterator",
  "--flag-file", "internal/featureflag/ff_ref_iterator.go", "--evidence", "on for all",
];

test("parses required args", () => {
  const a = parseOneFlagArgs(base);
  assert.equal(a.repoDir, repoPath);
  assert.equal(a.flagFile, "internal/featureflag/ff_ref_iterator.go");
  assert.equal(a.repo, "gitaly");
  assert.equal(a.flag, "ref_iterator");
  assert.deepEqual(a.evidence, ["on for all"]);
  assert.deepEqual(a.baseline, []);
  assert.equal(a.retryReason, undefined);
});

test("parses optional args", () => {
  const a = parseOneFlagArgs([...base, "--baseline", "./a:TestX, ./b:TestY", "--retry-reason", "fix", "--run-id", "r1"]);
  assert.deepEqual(a.baseline, ["./a:TestX", "./b:TestY"]);
  assert.equal(a.retryReason, "fix");
  assert.equal(a.runId, "r1");
});

test("--test-medic is optional and off by default", () => {
  assert.equal(parseOneFlagArgs(base).testMedic, false);
  assert.equal(parseOneFlagArgs([...base, "--test-medic"]).testMedic, true);
});

test("--adapter defaults to go and rejects unknown names", () => {
  assert.equal(parseOneFlagArgs(base).adapter, "go");
  assert.equal(parseOneFlagArgs([...base, "--adapter", "go"]).adapter, "go");
  assert.throws(() => parseOneFlagArgs([...base, "--adapter", "nope"]), /unknown adapter/);
});

test("--target uses the target's adapter and repo", () => {
  const noRepo = base.filter((_, i) => i !== 2 && i !== 3);
  const a = parseOneFlagArgs([...noRepo, "--target", "grafana-ts"]);
  assert.equal(a.repo, "akshxnsh/sundown-grafana");
  assert.equal(a.adapter, "typescript");
  assert.equal(a.resolvedAdapter.containerImage, "node:22");
  assert.deepEqual(a.resolvedAdapter.regenerateCommand(), ["make", "gen-feature-toggles"]);
  assert.equal(parseOneFlagArgs([...noRepo, "--target", "mattermost", "--adapter", "go"]).repo, "akshxnsh/sundown-mattermost");
  assert.equal(a.baseBranch, "main");
  assert.equal(parseOneFlagArgs(base).baseBranch, "main");
  assert.equal(parseOneFlagArgs([...noRepo, "--target", "mattermost"]).baseBranch, "master");
  assert.throws(() => parseOneFlagArgs([...noRepo, "--target", "nope"]), /unknown target/);
  assert.throws(() => parseOneFlagArgs([...noRepo, "--target", "mattermost", "--adapter", "typescript"]), /conflicts/);
});

const withArg = (name: string, value: string) => {
  const out = [...base];
  const i = out.indexOf(name);
  out[i + 1] = value;
  return out;
};

test("rejects paths escaping the trusted root", () => {
  assert.throws(() => parseOneFlagArgs(withArg("--repo-dir", "../outside")), /escapes the workspace root/);
  assert.throws(() => parseOneFlagArgs(withArg("--repo-dir", resolve(root, ".."))), /escapes the workspace root/);
  assert.throws(() => parseOneFlagArgs(withArg("--repo-dir", join(root, "missing"))), /does not exist/);
  assert.throws(() => parseOneFlagArgs([...base, "--targets-file", "../../etc/targets.yml", "--target", "x"]), /escapes the workspace root/);
});

test("rejects flag files outside the repo", () => {
  assert.throws(() => parseOneFlagArgs(withArg("--flag-file", "../x.go")), /relative path/);
  assert.throws(() => parseOneFlagArgs(withArg("--flag-file", "a/../../x.go")), /relative path/);
  assert.throws(() => parseOneFlagArgs(withArg("--flag-file", resolve(root, "x.go"))), /relative path/);
  assert.throws(() => parseOneFlagArgs(withArg("--flag-file", ".")), /must name a file/);
});

test("rejects bad names and ids", () => {
  assert.throws(() => parseOneFlagArgs(withArg("--flag", "a b; rm")), /invalid --flag/);
  assert.throws(() => parseOneFlagArgs(withArg("--flag", "a/../b")), /invalid --flag/);
  assert.throws(() => parseOneFlagArgs(withArg("--flag", "x".repeat(81))), /invalid --flag/);
  assert.throws(() => parseOneFlagArgs([...base, "--run-id", "../x"]), /invalid --run-id/);
  assert.throws(() => parseOneFlagArgs([...base, "--adapter", "go;x"]), /invalid --adapter/);
  assert.throws(() => parseOneFlagArgs([...base, "--retry-reason", "x".repeat(20001)]), /invalid --retry-reason/);
  assert.throws(() => parseOneFlagArgs([...base, "--baseline", "./a;rm"]), /invalid --baseline/);
  assert.throws(() => parseOneFlagArgs(["--repo-dir", repoPath, "--flag", "f", "--flag-file", "a.go", "--evidence", "e", "--target", "../x"]), /invalid --target/);
});

test("rejects missing and invalid args", () => {
  assert.throws(() => parseOneFlagArgs(base.slice(2)), /--repo-dir/);
  assert.throws(() => parseOneFlagArgs(base.map((x) => (x === "gitaly" ? "other" : x))), /--repo must be/);
  assert.throws(() => parseOneFlagArgs([...base, "--bogus", "1"]));
});
