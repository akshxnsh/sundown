import { test } from "node:test";
import assert from "node:assert/strict";
import { createGithub, type CommandRunner } from "./github.ts";
import { stepStorage } from "../crew/stepAbort.ts";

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

test("a transient error is retried with growing waits, then succeeds", async () => {
  const waits: number[] = [];
  const f = fake([
    () => ({ code: 1, stdout: "", stderr: "error connecting to api.github.com" }),
    () => ({ code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" }),
    () => ({ code: 0, stdout: '[{"headRefName":"sundown/a"}]' }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: [], sleep: async (ms) => void waits.push(ms) });
  assert.deepEqual(await gh.listOpenSundownBranches("me/fork"), ["sundown/a"]);
  assert.deepEqual(waits, [10_000, 20_000]);
  assert.deepEqual(f.calls[2], f.calls[0]);
});

test("a transient error gives up after 4 retries", async () => {
  const waits: number[] = [];
  const down = () => ({ code: 128, stdout: "", stderr: "fatal: Could not resolve host: github.com" });
  const f = fake([down, down, down, down, down]);
  const gh = createGithub(f.run, { allowedRepos: [], sleep: async (ms) => void waits.push(ms) });
  await assert.rejects(gh.listOpenSundownBranches("me/fork"), /resolve host/);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(waits, [10_000, 20_000, 40_000, 80_000]);
});

test("a step stopped during a retry wait ends the wait and starts no retry", async () => {
  const down = () => ({ code: 1, stdout: "", stderr: "HTTP 502" });
  // Both an injected sleep that never ends and the default sleep must give way to the abort.
  for (const sleep of [() => new Promise<void>(() => {}), undefined]) {
    const controller = new AbortController();
    const f = fake([down, down]);
    const gh = createGithub(f.run, { allowedRepos: [], ...(sleep ? { sleep } : {}) });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(stepStorage.run(controller.signal, () => gh.listOpenSundownBranches("me/fork")), /step stopped/);
    assert.equal(f.calls.length, 1);
  }
});

test("no command starts once the step is stopped", async () => {
  const controller = new AbortController();
  const f = fake([
    () => {
      controller.abort();
      return { code: 0, stdout: "https://github.com/me/fork.git" };
    },
  ]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await stepStorage.run(controller.signal, async () => {
    await assert.rejects(gh.pushBranch({ repoDir: "/r", repo: "me/fork", branch: "sundown/x" }), /step stopped/);
    await assert.rejects(gh.openPullRequest(pr), /step stopped/);
  });
  assert.equal(f.calls.length, 1);
});

test("a non-transient error fails at once, even when a branch name says timeout", async () => {
  const waits: number[] = [];
  const f = fake([() => ({ code: 1, stdout: "", stderr: "! [rejected] sundown/request-timeout (stale info)" })]);
  const gh = createGithub(f.run, { allowedRepos: [], sleep: async (ms) => void waits.push(ms) });
  await assert.rejects(gh.listOpenSundownBranches("me/fork"), /stale info/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(waits, []);
});

test("openPullRequest returns the existing PR when a retried create says it already exists", async () => {
  const f = fake([
    () => ({ code: 0, stdout: "[]" }),
    () => ({ code: 1, stdout: "", stderr: "Post https://api.github.com/graphql: EOF" }),
    () => ({ code: 1, stdout: "", stderr: 'a pull request for branch "sundown/x" into branch "main" already exists' }),
    () => ({ code: 0, stdout: '[{"number":8,"url":"https://github.com/me/fork/pull/8"}]' }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"], sleep: async () => {} });
  assert.deepEqual(await gh.openPullRequest(pr), { number: 8, url: "https://github.com/me/fork/pull/8", created: false });
  assert.deepEqual(f.calls[3], f.calls[0]);
});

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

test("openPullRequest draft adds --draft on create but not on reuse", async () => {
  const f = fake([() => ({ code: 0, stdout: "[]" }), () => ({ code: 0, stdout: "https://github.com/me/fork/pull/12\n" })]);
  await createGithub(f.run, { allowedRepos: ["me/fork"] }).openPullRequest({ ...pr, draft: true });
  assert.ok(f.calls[1]!.includes("--draft"));
  const g = fake([() => ({ code: 0, stdout: '[{"number":7,"url":"https://github.com/me/fork/pull/7"}]' })]);
  await createGithub(g.run, { allowedRepos: ["me/fork"] }).openPullRequest({ ...pr, draft: true });
  assert.equal(g.calls.length, 1);
  const h = fake([() => ({ code: 0, stdout: "[]" }), () => ({ code: 0, stdout: "https://github.com/me/fork/pull/12\n" })]);
  await createGithub(h.run, { allowedRepos: ["me/fork"] }).openPullRequest(pr);
  assert.ok(!h.calls[1]!.includes("--draft"));
});

test("markReady succeeds, treats already-ready as success, and fails otherwise", async () => {
  const f = fake([() => ({ code: 0, stdout: "" }), () => ({ code: 1, stdout: "", stderr: "Pull request #7 is already marked as ready" }), () => ({ code: 1, stdout: "", stderr: "boom" })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await gh.markReady({ repo: "me/fork", number: 7 });
  await gh.markReady({ repo: "me/fork", number: 7 });
  await assert.rejects(gh.markReady({ repo: "me/fork", number: 7 }), /boom/);
  assert.deepEqual(f.calls[0], ["gh", "pr", "ready", "7", "--repo", "me/fork"]);
});

test("closePullRequest passes the comment; both refuse non-allowlisted repos; no merge method", async () => {
  const f = fake([() => ({ code: 0, stdout: "" })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await gh.closePullRequest({ repo: "me/fork", number: 7, comment: "held: why" });
  assert.deepEqual(f.calls[0], ["gh", "pr", "close", "7", "--repo", "me/fork", "--comment", "held: why"]);
  await assert.rejects(gh.closePullRequest({ repo: "up/repo", number: 7, comment: "x" }), /allowlist/);
  await assert.rejects(gh.markReady({ repo: "up/repo", number: 7 }), /allowlist/);
  assert.equal(f.calls.length, 1);
  assert.ok(!Object.keys(gh).some((k) => /merge/i.test(k)));
});

test("listOpenSundownBranches filters by the given prefix and defaults to sundown/", async () => {
  const out = JSON.stringify([{ headRefName: "sundown/a" }, { headRefName: "team/x/b" }, { headRefName: "other" }]);
  const f = fake([() => ({ code: 0, stdout: out }), () => ({ code: 0, stdout: out }), () => ({ code: 0, stdout: out })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  assert.deepEqual(await gh.listOpenSundownBranches("me/fork"), ["sundown/a"]);
  assert.deepEqual(await gh.listOpenSundownBranches("me/fork", "team/x/"), ["team/x/b"]);
  await assert.rejects(gh.listOpenSundownBranches("me/fork", "../x/"), /invalid branch prefix/);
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

test("listOpenSundownBranches keeps only sundown/* heads", async () => {
  const f = fake([() => ({ code: 0, stdout: JSON.stringify([{ headRefName: "sundown/a" }, { headRefName: "feature/x" }]) })]);
  assert.deepEqual(await createGithub(f.run).listOpenSundownBranches("me/fork"), ["sundown/a"]);
  assert.deepEqual(f.calls[0], ["gh", "pr", "list", "--repo", "me/fork", "--state", "open", "--json", "headRefName", "--limit", "200"]);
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

test("updatePullRequestBody and commentOnPullRequest use --body-file; refuse other repos", async () => {
  const f = fake([() => ({ code: 0, stdout: "" }), () => ({ code: 0, stdout: "" })]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  await gh.updatePullRequestBody({ repo: "me/fork", number: 7, body: "b" });
  await gh.commentOnPullRequest({ repo: "me/fork", number: 7, body: "c" });
  assert.deepEqual(f.calls[0]!.slice(0, 5), ["gh", "pr", "edit", "7", "--repo"]);
  assert.ok(f.calls[0]!.includes("--body-file"));
  assert.deepEqual(f.calls[1]!.slice(0, 4), ["gh", "pr", "comment", "7"]);
  assert.ok(f.calls[1]!.includes("--body-file"));
  await assert.rejects(gh.updatePullRequestBody({ repo: "x/y", number: 7, body: "b" }), /allowlist/);
  await assert.rejects(gh.commentOnPullRequest({ repo: "x/y", number: 7, body: "b" }), /allowlist/);
  await assert.rejects(gh.addLabels({ repo: "x/y", number: 7, labels: ["a"] }), /allowlist/);
  assert.equal(f.calls.length, 2);
});

test("addLabels adds each label, warns on a missing label and fails on other errors", async () => {
  const warnings: string[] = [];
  const f = fake([
    () => ({ code: 0, stdout: "" }),
    () => ({ code: 1, stdout: "", stderr: "'sundown-held' not found" }),
    () => ({ code: 1, stdout: "", stderr: "boom" }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"], warn: (m) => warnings.push(m) });
  await gh.addLabels({ repo: "me/fork", number: 3, labels: ["sundown", "sundown-held"] });
  assert.equal(f.calls[0]![f.calls[0]!.indexOf("--add-label") + 1], "sundown");
  assert.equal(warnings.length, 1);
  await assert.rejects(gh.addLabels({ repo: "me/fork", number: 3, labels: ["x"] }), /boom/);
  assert.ok(!f.calls.some((c) => c.includes("create")));
});

test("ensureLabels creates only the missing labels with fixed colors", async () => {
  const f = fake([
    () => ({ code: 0, stdout: JSON.stringify([{ name: "sundown" }, { name: "bug" }]) }),
    () => ({ code: 0, stdout: "" }),
    () => ({ code: 0, stdout: "" }),
  ]);
  const r = await createGithub(f.run, { allowedRepos: ["me/fork"] }).ensureLabels({ repo: "me/fork" });
  assert.deepEqual(r, { created: ["needs-human-review", "sundown-held"], failed: [] });
  assert.deepEqual(f.calls[0], ["gh", "label", "list", "--repo", "me/fork", "--json", "name", "--limit", "200"]);
  assert.deepEqual(f.calls[1], ["gh", "label", "create", "needs-human-review", "--repo", "me/fork", "--color", "d93f0b", "--description", "A person must review this before merge"]);
  assert.deepEqual(f.calls[2], ["gh", "label", "create", "sundown-held", "--repo", "me/fork", "--color", "ededed", "--description", "Sundown held this flag; see the PR comment"]);
});

test("ensureLabels reports failures without throwing and refuses other repos", async () => {
  const f = fake([
    () => ({ code: 0, stdout: "[]" }),
    () => ({ code: 0, stdout: "" }),
    () => ({ code: 1, stdout: "", stderr: "denied" }),
    () => ({ code: 0, stdout: "" }),
  ]);
  const gh = createGithub(f.run, { allowedRepos: ["me/fork"] });
  const r = await gh.ensureLabels({ repo: "me/fork" });
  assert.deepEqual(r.created, ["sundown", "sundown-held"]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0]!.name, "needs-human-review");
  assert.match(r.failed[0]!.error, /denied/);
  await assert.rejects(gh.ensureLabels({ repo: "x/y" }), /allowlist/);
  assert.equal(f.calls.length, 4);
});
