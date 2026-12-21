import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitFirstSeen } from "./gitAge.ts";

function git(dir: string, args: string[], date?: string) {
  const env = { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
  execFileSync("git", args, { cwd: dir, env, stdio: "ignore", windowsHide: true });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gitage-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "flags.go"), "type F struct {\n\tAlpha bool\n}\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "one"], "2024-01-01T00:00:00Z");
  writeFileSync(join(dir, "flags.go"), "type F struct {\n\tAlpha bool\n\tBeta bool\n}\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "two"], "2024-06-01T00:00:00Z");
  return dir;
}

test("gitFirstSeen finds earliest commit date per name", () => {
  const dir = makeRepo();
  try {
    const got = gitFirstSeen(dir, ["Alpha", "Beta", "Gamma"], ["flags.go"]);
    assert.equal(got.get("Alpha")?.toISOString(), "2024-01-01T00:00:00.000Z");
    assert.equal(got.get("Beta")?.toISOString(), "2024-06-01T00:00:00.000Z");
    assert.equal(got.has("Gamma"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeMovedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gitage-mv-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  const body = "type F struct {\n\tAlpha bool\n\tpadding1 int\n\tpadding2 int\n}\n";
  writeFileSync(join(dir, "flags.go"), body);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "one"], "2020-01-01T00:00:00Z");
  mkdirSync(join(dir, "newdir"));
  git(dir, ["mv", "flags.go", "newdir/flags.go"]);
  git(dir, ["commit", "-q", "-m", "move"], "2022-01-01T00:00:00Z");
  writeFileSync(join(dir, "newdir", "flags.go"), body.replace("}\n", "\tBeta bool\n}\n"));
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "three"], "2023-01-01T00:00:00Z");
  return dir;
}

test("gitFirstSeen follows renames for a single path", () => {
  const dir = makeMovedRepo();
  try {
    const got = gitFirstSeen(dir, ["Alpha", "Beta"], ["newdir/flags.go"]);
    assert.equal(got.get("Alpha")?.toISOString(), "2020-01-01T00:00:00.000Z");
    assert.equal(got.get("Beta")?.toISOString(), "2023-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitFirstSeen refines root-commit names across moves with a glob pathspec", () => {
  const dir = makeMovedRepo();
  try {
    const got = gitFirstSeen(dir, ["Alpha", "Beta"], ["newdir/*.go"]);
    assert.equal(got.get("Alpha")?.toISOString(), "2020-01-01T00:00:00.000Z");
    assert.equal(got.get("Beta")?.toISOString(), "2023-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitFirstSeen keeps path-based date when refinement fails", () => {
  const dir = makeMovedRepo();
  try {
    const got = gitFirstSeen(dir, ["Alpha"], ["newdir/*.go"], {
      runGit: (args, cwd, t) => {
        if (args.some((a) => a.startsWith("-S"))) throw new Error("boom");
        return execFileSync("git", args, { cwd, encoding: "utf8", timeout: t, windowsHide: true });
      },
    });
    assert.equal(got.get("Alpha")?.toISOString(), "2022-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitFirstSeen returns empty map for a non-repo dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "gitage-none-"));
  mkdirSync(join(dir, "sub"));
  try {
    assert.equal(gitFirstSeen(join(dir, "sub"), ["Alpha"], ["flags.go"], { runGit: () => { throw new Error("not a repo"); } }).size, 0);
    assert.equal(gitFirstSeen(dir, ["Alpha"], ["flags.go"]).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitFirstSeen returns empty map when runGit throws", () => {
  const got = gitFirstSeen(".", ["Alpha"], ["flags.go"], {
    runGit: () => {
      throw new Error("boom");
    },
  });
  assert.equal(got.size, 0);
});

test("gitFirstSeen returns empty map for shallow repos and bad pathspecs", () => {
  const shallow = gitFirstSeen(".", ["Alpha"], ["f.go"], { runGit: () => "true\n" });
  assert.equal(shallow.size, 0);
  const bad = gitFirstSeen(".", ["Alpha"], ["--output=x"], { runGit: () => "false\n" });
  assert.equal(bad.size, 0);
});
