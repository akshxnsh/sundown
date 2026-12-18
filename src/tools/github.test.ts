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

test("openPullRequest surfaces gh failures", async () => {
  const f = fake([() => ({ code: 1, stdout: "", stderr: "boom" })]);
  await assert.rejects(createGithub(f.run, { allowedRepos: ["me/fork"] }).openPullRequest(pr), /boom/);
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
