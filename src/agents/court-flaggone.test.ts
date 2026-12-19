import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFlagGone } from "./court.ts";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8" });
}
function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "court-gone-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.txt", "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "feat");
  for (const [k, v] of Object.entries(files)) put(dir, k, v);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "edit", "--allow-empty");
  return dir;
}
const o = (dir: string, flag = "foo_bar") => ({ repoDir: dir, baseRef: "main", branch: "feat", flag });

test("clean branch passes", async () => {
  const c = await checkFlagGone(o(repo({ "a.go": "package a\n" })));
  assert.equal(c.name, "flagGone");
  assert.equal(c.passed, true);
});

test("scope nonTest ignores test files; the full scope still reports them", async () => {
  const dir = repo({ "a_test.go": "package a\n\nvar x = \"foo_bar\"\n" });
  assert.equal((await checkFlagGone({ ...o(dir), scope: "nonTest" })).passed, true);
  assert.equal((await checkFlagGone({ ...o(dir), scope: "all" })).passed, false);
  assert.equal((await checkFlagGone(o(dir))).passed, false);
  const src = repo({ "cfg/reg.go": "package a\n\nvar x = \"foo_bar\"\n" });
  const c = await checkFlagGone({ ...o(src), scope: "nonTest" });
  assert.equal(c.passed, false);
  assert.match(c.detail, /cfg\/reg\.go:3/);
});

test("leftover registration fails with path:line", async () => {
  const c = await checkFlagGone(o(repo({ "cfg/reg.go": "package a\n\nvar x = \"foo_bar\"\n" })));
  assert.equal(c.passed, false);
  assert.equal(c.detail, "still references foo_bar: cfg/reg.go:3");
});

test("matches only in docs, changelog or generated files pass", async () => {
  const dir = repo({ "docs/x.txt": "foo_bar\n", "README.md": "foo_bar\n", "CHANGELOG": "foo_bar\n", "gen/out.txt": "foo_bar\n" });
  const c = await checkFlagGone({ ...o(dir), generatedPaths: ["gen/**"] });
  assert.equal(c.passed, true, c.detail);
});

test("whole word: foo_bar_v2 does not trip foo_bar", async () => {
  const dir = repo({ "a.go": "foo_bar_v2\n" });
  assert.equal((await checkFlagGone(o(dir))).passed, true);
  put(dir, "b.go", "if foo_bar {\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "more");
  assert.match((await checkFlagGone(o(dir))).detail, /b\.go:1/);
});

test("40 references list exactly 30 file:line entries", async () => {
  const body = Array.from({ length: 40 }, () => "foo_bar").join("\n") + "\n";
  const c = await checkFlagGone(o(repo({ "cfg/many.go": body })));
  assert.equal(c.passed, false);
  assert.equal(c.detail.match(/cfg\/many\.go:\d+/g)?.length, 30);
  assert.match(c.detail, /cfg\/many\.go:30\b/);
  assert.doesNotMatch(c.detail, /cfg\/many\.go:31\b/);
  assert.match(c.detail, /\+10 more/);
});

test("git failure returns infra", async () => {
  const c = await checkFlagGone({ ...o(repo({})), branch: "nope" });
  assert.equal(c.passed, false);
  assert.equal(c.infra, true);
  const r = await checkFlagGone({ ...o(repo({})), runner: async () => ({ exitCode: 128, output: "fatal" }) });
  assert.equal(r.infra, true);
});
