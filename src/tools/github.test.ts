import { test } from "node:test";
import assert from "node:assert/strict";
import { createGithub, type CommandRunner } from "./github.ts";

function fake(responses: ((cmd: string[]) => { code: number; stdout: string; stderr?: string })[]) {
  const calls: string[][] = [];
  const run: CommandRunner = async (cmd) => {
    calls.push(cmd);
    const r = responses.shift()!(cmd);
    return { code: r.code, stdout: r.stdout, stderr: r.stderr ?? "" };
  };
  return { run, calls };
}
const pr = { repo: "me/fork", base: "main", head: "sundown/x", title: "t", body: "b" };

test("openPullRequest reuses an existing open PR", async () => {
  const f = fake([() => ({ code: 0, stdout: '[{"number":7,"url":"https://github.com/me/fork/pull/7"}]' })]);
  const r = await createGithub(f.run, { allowedRepos: ["me/fork"] }).openPullRequest(pr);
  assert.deepEqual(r, { number: 7, url: "https://github.com/me/fork/pull/7", created: false });
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0]!.includes("--head") && f.calls[0]!.includes("sundown/x"));
});

test("openPullRequest creates when none exists", async () => {
  const f = fake([
    () => ({ code: 0, stdout: "[]" }),
    () => ({ code: 0, stdout: "https://github.com/me/fork/pull/12\n" }),
  ]);
  const r = await createGithub(f.run, { allowedRepos: ["me/fork"] }).openPullRequest(pr);
  assert.deepEqual(r, { number: 12, url: "https://github.com/me/fork/pull/12", created: true });
  assert.ok(f.calls[1]!.includes("--body-file"));
  assert.equal(f.calls[1]![f.calls[1]!.indexOf("--base") + 1], "main");
});

test("openPullRequest refuses non-main base and non-allowlisted repo without calling gh", async () => {
  const f = fake([]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await assert.rejects(gh.openPullRequest({ ...pr, base: "develop" }), /base must be "main"/);
  await assert.rejects(gh.openPullRequest({ ...pr, repo: "upstream/repo" }), /allowlist/);
  assert.equal(f.calls.length, 0);
});

test("openPullRequest follows the configured base branch", async () => {
  const f = fake([() => ({ code: 0, stdout: "[]" }), () => ({ code: 0, stdout: "https://github.com/me/fork/pull/9\n" })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"], baseBranch: "master" });
  await gh.openPullRequest({ ...pr, base: "master" });
  assert.equal(f.calls[1]![f.calls[1]!.indexOf("--base") + 1], "master");
  await assert.rejects(gh.openPullRequest(pr), /base must be "master"/);
});

test("openPullRequest surfaces gh failures", async () => {
  const f = fake([() => ({ code: 1, stdout: "", stderr: "boom" })]);
  await assert.rejects(createGithub(f.run, { allowedRepos: ["me/fork"] }).openPullRequest(pr), /boom/);
});

test("getPrChecks accepts exit code 8 with JSON, rejects otherwise", async () => {
  const f = fake([
    () => ({ code: 8, stdout: '[{"name":"build","state":"PENDING"}]' }),
    () => ({ code: 1, stdout: "", stderr: "nope" }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: [] });
  assert.deepEqual(await gh.getPrChecks("me/fork", 3), [{ name: "build", state: "PENDING" }]);
  await assert.rejects(gh.getPrChecks("me/fork", 3), /nope/);
});

test("pushBranch fetches the existing remote branch and leases on its sha", async () => {
  const sha = "a".repeat(40);
  const f = fake([
    () => ({ code: 0, stdout: "https://github.com/me/fork.git\n" }),
    () => ({ code: 0, stdout: "" }),
    () => ({ code: 0, stdout: `${sha}\n` }),
    () => ({ code: 0, stdout: "" }),
  ]);
  await createGithub(f.run, { allowedRepos: ["me/fork"] }).pushBranch({ repoDir: "/r", repo: "me/fork", branch: "sundown/x" });
  assert.deepEqual(f.calls[1], ["git", "-C", "/r", "fetch", "origin", "sundown/x"]);
  assert.deepEqual(f.calls[3], ["git", "-C", "/r", "push", `--force-with-lease=sundown/x:${sha}`, "origin", "sundown/x"]);
});

test("pushBranch does a plain -u push when the remote branch does not exist", async () => {
  const f = fake([
    () => ({ code: 0, stdout: "https://github.com/me/fork.git\n" }),
    () => ({ code: 128, stdout: "", stderr: "fatal: couldn't find remote ref sundown/x" }),
    () => ({ code: 0, stdout: "" }),
  ]);
  await createGithub(f.run, { allowedRepos: ["me/fork"] }).pushBranch({ repoDir: "/r", repo: "me/fork", branch: "sundown/x" });
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2], ["git", "-C", "/r", "push", "-u", "origin", "sundown/x"]);
});

test("pushBranch refuses wrong remote and wrong branch", async () => {
  const f = fake([() => ({ code: 0, stdout: "git@github.com:upstream/repo\n" })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await assert.rejects(gh.pushBranch({ repoDir: "/r", repo: "me/fork", branch: "sundown/x" }), /does not match/);
  assert.equal(f.calls.length, 1);
  await assert.rejects(gh.pushBranch({ repoDir: "/r", repo: "me/fork", branch: "main" }), /invalid branch/);
  assert.equal(f.calls.length, 1);
});

test("getPrChecks and getPrStatus parse gh json", async () => {
  const f = fake([
    () => ({ code: 0, stdout: '[{"name":"build","state":"SUCCESS"}]' }),
    () => ({ code: 0, stdout: '{"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN"}' }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: [] });
  assert.deepEqual(await gh.getPrChecks("me/fork", 3), [{ name: "build", state: "SUCCESS" }]);
  assert.deepEqual(await gh.getPrStatus("me/fork", 3), { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
  assert.deepEqual(f.calls[0], ["gh", "pr", "checks", "3", "--repo", "me/fork", "--json", "name,state"]);
});
