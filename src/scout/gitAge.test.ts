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

function initRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function commitAll(dir: string, message: string, date: string) {
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", message], date);
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

function withDir(make: () => string, fn: (dir: string) => void) {
  const dir = make();
  try {
    fn(dir);
  } finally {
    cleanup(dir);
  }
}

function makeRepo(): string {
  const dir = initRepo("gitage-");
  writeFileSync(join(dir, "flags.go"), "type F struct {\n\tAlpha bool\n}\n");
  commitAll(dir, "one", "2024-01-01T00:00:00Z");
  writeFileSync(join(dir, "flags.go"), "type F struct {\n\tAlpha bool\n\tBeta bool\n}\n");
  commitAll(dir, "two", "2024-06-01T00:00:00Z");
  return dir;
}

function makeMovedRepo(): string {
  const dir = initRepo("gitage-mv-");
  const body = "type F struct {\n\tAlpha bool\n\tpadding1 int\n\tpadding2 int\n}\n";
  writeFileSync(join(dir, "flags.go"), body);
  commitAll(dir, "one", "2020-01-01T00:00:00Z");
  mkdirSync(join(dir, "newdir"));
  git(dir, ["mv", "flags.go", "newdir/flags.go"]);
  git(dir, ["commit", "-q", "-m", "move"], "2022-01-01T00:00:00Z");
  writeFileSync(join(dir, "newdir", "flags.go"), body.replace("}\n", "\tBeta bool\n}\n"));
  commitAll(dir, "three", "2023-01-01T00:00:00Z");
  return dir;
}

function assertDates(got: Map<string, Date>, expected: Record<string, string>) {
  for (const [name, iso] of Object.entries(expected)) {
    assert.equal(got.get(name)?.toISOString(), iso);
  }
}

test("gitFirstSeen finds earliest commit date per name", () => {
  withDir(makeRepo, (dir) => {
    const got = gitFirstSeen(dir, ["Alpha", "Beta", "Gamma"], ["flags.go"]);
    assertDates(got, { Alpha: "2024-01-01T00:00:00.000Z", Beta: "2024-06-01T00:00:00.000Z" });
    assert.equal(got.has("Gamma"), false);
  });
});

test("gitFirstSeen follows renames for a single path", () => {
  withDir(makeMovedRepo, (dir) => {
    const got = gitFirstSeen(dir, ["Alpha", "Beta"], ["newdir/flags.go"]);
    assertDates(got, { Alpha: "2020-01-01T00:00:00.000Z", Beta: "2023-01-01T00:00:00.000Z" });
  });
});

test("gitFirstSeen refines root-commit names across moves with a glob pathspec", () => {
  withDir(makeMovedRepo, (dir) => {
    const got = gitFirstSeen(dir, ["Alpha", "Beta"], ["newdir/*.go"]);
    assertDates(got, { Alpha: "2020-01-01T00:00:00.000Z", Beta: "2023-01-01T00:00:00.000Z" });
  });
});

test("gitFirstSeen keeps path-based date when refinement fails", () => {
  withDir(makeMovedRepo, (dir) => {
    const got = gitFirstSeen(dir, ["Alpha"], ["newdir/*.go"], {
      runGit: (args, cwd, t) => {
        if (args.some((a) => a.startsWith("-S"))) throw new Error("boom");
        return execFileSync("git", args, { cwd, encoding: "utf8", timeout: t, windowsHide: true });
      },
    });
    assertDates(got, { Alpha: "2022-01-01T00:00:00.000Z" });
  });
});

test("gitFirstSeen returns empty map for a non-repo dir", () => {
  withDir(
    () => {
      const dir = mkdtempSync(join(tmpdir(), "gitage-none-"));
      mkdirSync(join(dir, "sub"));
      return dir;
    },
    (dir) => {
      assert.equal(gitFirstSeen(join(dir, "sub"), ["Alpha"], ["flags.go"], { runGit: () => { throw new Error("not a repo"); } }).size, 0);
      assert.equal(gitFirstSeen(dir, ["Alpha"], ["flags.go"]).size, 0);
    },
  );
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
