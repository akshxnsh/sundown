import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOneFlagArgs } from "./oneflag.ts";

const base = [
  "--repo-dir", "/tmp/g", "--repo", "gitaly", "--flag", "ref_iterator",
  "--flag-file", "internal/featureflag/ff_ref_iterator.go", "--evidence", "on for all",
];

test("parses required args", () => {
  const a = parseOneFlagArgs(base);
  assert.equal(a.repoDir, "/tmp/g");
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

test("rejects missing and invalid args", () => {
  assert.throws(() => parseOneFlagArgs(base.slice(2)), /--repo-dir/);
  assert.throws(() => parseOneFlagArgs(base.map((x) => (x === "gitaly" ? "other" : x))), /--repo must be/);
  assert.throws(() => parseOneFlagArgs([...base, "--bogus", "1"]));
});
