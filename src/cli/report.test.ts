import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trialNightSpecs } from "../report/testLog.ts";
import { gitCommit, gitFullSha, gitRepoUrl, runReport } from "./report.ts";

const events = trialNightSpecs().map(([time, agent, event, flag, data]) => ({
  ts: `2026-12-19T${time}Z`,
  runId: "run-aaaa-1",
  agent,
  event,
  ...(flag ? { flag } : {}),
  ...(data !== undefined ? { data } : {}),
}));

function setup(): { cwd: string; day: string } {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-report-"));
  const day = join(cwd, "runs", "2026-12-19");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "run-aaaa-1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  mkdirSync(join(cwd, "runs", "2026-12-18"), { recursive: true });
  writeFileSync(join(cwd, "runs", "2026-12-18", "night.json"), JSON.stringify({ date: "2026-12-18", status: "completed", tiles: { prsReady: 2, held: 0 } }));
  writeFileSync(join(cwd, "sundown.targets.yml"), "targets: []\n");
  return { cwd, day };
}

test("report CLI writes night.json, index.html, slack.txt and runs/index.html", () => {
  const { cwd, day } = setup();
  try {
    const r = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", out: "runs/2026-12-19", reportUrl: "https://reports.example/2026-12-19/", cwd, commit: () => "abc1234" });
    assert.equal(r.ok, true);
    assert.equal(r.files.length, 5);
    for (const f of r.files) assert.ok(existsSync(f), f);

    const night = JSON.parse(readFileSync(join(day, "night.json"), "utf8"));
    assert.equal(night.date, "2026-12-19");
    assert.equal(night.status, "completed_with_issues");
    assert.equal(night.flags[0].prUrl, "https://github.com/o/r/pull/7");
    assert.equal(night.links.version, "abc1234");
    assert.equal(night.links.config, "sundown.targets.yml");
    assert.equal(night.links.rawLog, "run-aaaa-1.jsonl");
    const html = readFileSync(join(day, "index.html"), "utf8");
    assert.ok(html.includes("Sundown Morning Report") && html.includes("Version: abc1234") && html.includes('href="log.html#L'));
    const slack = readFileSync(join(day, "slack.txt"), "utf8");
    assert.ok(slack.includes("https://reports.example/2026-12-19/#flag-usesessionstorageforredirection"));
    const idx = readFileSync(join(cwd, "runs", "index.html"), "utf8");
    assert.ok(idx.includes("2026-12-18/index.html") && idx.includes("2026-12-19/index.html"));
    assert.ok(idx.indexOf("2026-12-19") < idx.indexOf("2026-12-18"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("report CLI records a missing git commit as not recorded", () => {
  const { cwd, day } = setup();
  try {
    assert.equal(runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", cwd, commit: () => null }).ok, true);
    assert.equal(JSON.parse(readFileSync(join(day, "night.json"), "utf8")).links.version, "not recorded");
    assert.ok(readFileSync(join(day, "index.html"), "utf8").includes("Version: not recorded"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA2 = "fedcba9876543210fedcba9876543210fedcba98";

test("gitCommit reads a plain .git directory (loose and packed refs, detached HEAD)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-git-"));
  try {
    assert.equal(gitCommit(cwd), undefined);
    const git = join(cwd, ".git");
    mkdirSync(join(git, "refs", "heads"), { recursive: true });
    writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
    assert.equal(gitCommit(cwd), undefined);
    writeFileSync(join(git, "packed-refs"), `# pack-refs\n${SHA2} refs/heads/main\n`);
    assert.equal(gitCommit(cwd), "fedcba9");
    writeFileSync(join(git, "refs", "heads", "main"), SHA + "\n");
    assert.equal(gitCommit(cwd), "0123456");
    writeFileSync(join(git, "HEAD"), SHA2 + "\n");
    assert.equal(gitCommit(cwd), "fedcba9");
    writeFileSync(join(git, "HEAD"), "ref: refs/../../etc\n");
    assert.equal(gitCommit(cwd), undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitCommit follows a worktree .git file to its common dir", () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-git-"));
  try {
    const common = join(root, "main", ".git");
    const wtGit = join(common, "worktrees", "wt");
    const wt = join(root, "wt");
    mkdirSync(join(common, "refs", "heads"), { recursive: true });
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(common, "refs", "heads", "feat"), SHA2 + "\n");
    writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feat\n");
    writeFileSync(join(wtGit, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
    assert.equal(gitCommit(wt), "fedcba9");
    writeFileSync(join(wt, ".git"), "garbage\n");
    assert.equal(gitCommit(wt), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("report CLI writes log.html and links the footer to the repo when it is known", () => {
  const { cwd, day } = setup();
  try {
    const r = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", cwd, commit: () => SHA, repoUrl: "git@github.com:o/r.git" });
    assert.equal(r.ok, true);
    const log = readFileSync(join(day, "log.html"), "utf8");
    assert.ok(log.includes("Sundown run log") && log.includes('id="L1"') && log.includes('href="index.html"') && log.includes('href="run-aaaa-1.jsonl"'));
    const night = JSON.parse(readFileSync(join(day, "night.json"), "utf8"));
    assert.equal(night.links.version, "0123456");
    assert.equal(night.links.commit, SHA);
    assert.equal(night.links.repoUrl, "https://github.com/o/r");
    const html = readFileSync(join(day, "index.html"), "utf8");
    assert.ok(html.includes(`href="https://github.com/o/r/blob/${SHA}/sundown.targets.yml"`));
    assert.ok(html.includes(`href="https://github.com/o/r/commit/${SHA}"`));
    assert.ok(html.includes('href="log.html"') && html.includes('href="run-aaaa-1.jsonl">Raw .jsonl'));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("report CLI copies a log from outside the out dir and rejects a non-github repo url", () => {
  const { cwd } = setup();
  try {
    const r = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", out: "out/2026-12-19", cwd, commit: () => null });
    assert.equal(r.ok, true);
    const copy = join(cwd, "out", "2026-12-19", "run-aaaa-1.jsonl");
    assert.equal(readFileSync(copy, "utf8"), readFileSync(join(cwd, "runs", "2026-12-19", "run-aaaa-1.jsonl"), "utf8"));
    const html = readFileSync(join(cwd, "out", "2026-12-19", "index.html"), "utf8");
    assert.ok(html.includes('href="run-aaaa-1.jsonl">Raw .jsonl') && !html.includes("/blob/") && !html.includes("/commit/"));
    const bad = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", cwd, repoUrl: "https://gitlab.com/o/r" });
    assert.equal(bad.ok, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitFullSha and gitRepoUrl read the worktree's common dir config", () => {
  const root = mkdtempSync(join(tmpdir(), "sundown-git-"));
  try {
    const common = join(root, "main", ".git");
    const wtGit = join(common, "worktrees", "wt");
    const wt = join(root, "wt");
    mkdirSync(join(common, "refs", "heads"), { recursive: true });
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(common, "refs", "heads", "feat"), SHA2 + "\n");
    writeFileSync(join(common, "config"), '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/x/y\n[remote "origin"]\n\turl = git@github.com:o/r.git\n');
    writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feat\n");
    writeFileSync(join(wtGit, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
    assert.equal(gitFullSha(wt), SHA2);
    assert.equal(gitRepoUrl(wt), "https://github.com/o/r");
    writeFileSync(join(common, "config"), '[remote "origin"]\n\turl = https://example.com/o/r\n');
    assert.equal(gitRepoUrl(wt), undefined);
    assert.equal(gitRepoUrl(root), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("report CLI rejects a missing log without writing", () => {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-report-"));
  try {
    const r = runReport({ log: "runs/2026-12-19/none.jsonl", cwd });
    assert.equal(r.ok, false);
    assert.deepEqual(r.files, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
