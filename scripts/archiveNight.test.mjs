import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveNight } from "./archiveNight.mjs";

function fakeGit(failOn) {
  const calls = [];
  const copied = [];
  const git = async (args, cwd) => {
    calls.push({ args, cwd });
    const key = args.find((a) => ["fetch", "worktree", "add", "commit", "push", "prune"].includes(a));
    if (args.includes("commit")) {
      // the files were copied into the worktree before the commit
      const wt = cwd;
      copied.push(wt);
    }
    if (failOn && key === failOn && !(failOn === "worktree" && args[1] === "remove")) return { code: 1, stdout: "", stderr: "boom" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { git, calls, copied };
}

function files() {
  const dir = mkdtempSync(join(tmpdir(), "sundown-arch-test-"));
  const a = join(dir, "a.jsonl");
  const b = join(dir, "night.json");
  writeFileSync(a, "x");
  writeFileSync(b, "{}");
  return { dir, a, b, missing: join(dir, "nope.html"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("archiveNight: runs fetch, worktree add, add, commit, push, worktree remove in order", async () => {
  const f = files();
  try {
    const { git, calls } = fakeGit();
    const r = await archiveNight({ cwd: "/repo", runId: "run-1", date: "2026-01-01", files: [f.a, f.b], git });
    assert.deepEqual(r, { ok: true, branch: "official/run-1" });
    const seq = calls.map((c) => c.args.filter((a) => !a.startsWith("user.") && a !== "-c").slice(0, 3).join(" "));
    assert.match(seq[0], /^fetch origin main$/);
    assert.match(seq[1], /^worktree add --detach$/);
    assert.equal(calls[1].args.at(-1), "origin/main");
    assert.match(seq[2], /^add -- runs\/official-2026-01-01$/);
    assert.ok(calls[3].args.includes("commit"));
    assert.ok(calls[3].args.includes("Official night 2026-01-01: run log (run-1)"));
    assert.deepEqual(calls[4].args, ["push", "origin", "HEAD:refs/heads/official/run-1"]);
    assert.deepEqual(calls[5].args.slice(0, 3), ["worktree", "remove", "--force"]);
    assert.deepEqual(calls[6].args, ["worktree", "prune"]);
  } finally { f.done(); }
});

test("archiveNight: a bad runId or date is refused with no git call", async () => {
  for (const [runId, date] of [["../x", "2026-01-01"], ["a b", "2026-01-01"], ["..", "2026-01-01"], ["ok", "2026-1-1"], ["ok", "../2026"]]) {
    const { git, calls } = fakeGit();
    const r = await archiveNight({ cwd: "/repo", runId, date, files: [], git });
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
  }
});

test("archiveNight: a failing push still removes the worktree and returns ok:false", async () => {
  const { git, calls } = fakeGit("push");
  const r = await archiveNight({ cwd: "/repo", runId: "run-1", date: "2026-01-01", files: [], git });
  assert.equal(r.ok, false);
  assert.match(r.reason, /push failed/);
  assert.ok(calls.some((c) => c.args[0] === "worktree" && c.args[1] === "remove"));
  assert.ok(calls.some((c) => c.args[0] === "worktree" && c.args[1] === "prune"));
});

test("archiveNight: missing files are skipped", async () => {
  const f = files();
  try {
    const { git } = fakeGit();
    const r = await archiveNight({ cwd: "/repo", runId: "run-1", date: "2026-01-01", files: [f.a, f.missing], git });
    assert.equal(r.ok, true);
    assert.ok(existsSync(f.a));
  } finally { f.done(); }
});

test("archiveNight: a throwing git never throws", async () => {
  const r = await archiveNight({ cwd: "/repo", runId: "run-1", date: "2026-01-01", files: [], git: async () => { throw new Error("spawn"); } });
  assert.equal(r.ok, false);
});
