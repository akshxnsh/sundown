import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trialNightSpecs } from "../report/testLog.ts";
import { assertSafeGitArgs, parsePublishArgs, resolveGitExe, runPublish } from "./publish.ts";
import type { Deps, GitResult } from "./publish.ts";

const SECRET = "https://hooks.slack.com/services/T000/B000/SECRETSECRET";
const PAGES = "https://pages.example/sundown/";
const LOG = "runs/2026-12-19/run-aaaa-1.jsonl";

const events = trialNightSpecs().map(([time, agent, event, flag, data]) => ({
  ts: `2026-12-19T${time}Z`,
  runId: "run-aaaa-1",
  agent,
  event,
  ...(flag ? { flag } : {}),
  ...(data !== undefined ? { data } : {}),
}));

interface Harness {
  cwd: string;
  deps: Deps;
  gitCalls: { args: string[]; cwd: string }[];
  out: string[];
  fetchCalls: { url: string; init?: RequestInit | undefined }[];
  trees: string[];
  committed: Map<string, string>;
}

interface Opts {
  env?: Record<string, string | undefined>;
  pushResults?: Partial<GitResult>[];
  branchExists?: boolean;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  defaultBranch?: string;
  lsRemoteFails?: boolean;
  fetchFails?: boolean;
}

function harness(opts: Opts = {}): Harness {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-publish-"));
  mkdirSync(join(cwd, "runs", "2026-12-19"), { recursive: true });
  writeFileSync(join(cwd, LOG), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const gitCalls: Harness["gitCalls"] = [];
  const out: string[] = [];
  const fetchCalls: Harness["fetchCalls"] = [];
  const trees: string[] = [];
  const committed = new Map<string, string>();
  const pushes = [...(opts.pushResults ?? [])];
  const git = async (args: string[], at: string): Promise<GitResult> => {
    gitCalls.push({ args, cwd: at });
    const ok: GitResult = { code: 0, stdout: "", stderr: "" };
    if (args[0] === "symbolic-ref") return opts.defaultBranch ? { ...ok, stdout: `origin/${opts.defaultBranch}\n` } : { ...ok, code: 1 };
    if (args[0] === "ls-remote") {
      if (opts.lsRemoteFails) return { ...ok, code: 128, stderr: "fatal: unable to access" };
      return opts.branchExists === false ? ok : { ...ok, stdout: "abc123\trefs/heads/gh-pages\n" };
    }
    if (args[0] === "fetch") return opts.fetchFails ? { ...ok, code: 128, stderr: "fatal: fetch broke" } : ok;
    if (args[0] === "worktree" && args[1] === "add") {
      const tree = args[args.indexOf("--") + 1]!;
      trees.push(tree);
      mkdirSync(join(tree, "runs", "2026-12-17"), { recursive: true });
      mkdirSync(join(tree, "runs", "2026-12-18"), { recursive: true });
      writeFileSync(join(tree, "runs", "2026-12-17", "night.json"), JSON.stringify({ date: "2026-12-17", status: "stopped", tiles: { prsReady: 0, held: 1 } }));
      writeFileSync(join(tree, "runs", "2026-12-18", "night.json"), JSON.stringify({ date: "2026-12-18", status: "completed", tiles: { prsReady: 2, held: 0 } }));
      return ok;
    }
    if (args[0] === "status") return { ...ok, stdout: "A x\n" };
    if (args.includes("commit")) {
      for (const f of ["runs/2026-12-19/index.html", "runs/2026-12-19/log.html", "runs/2026-12-19/run-aaaa-1.jsonl", "runs/2026-12-19/night.json", "index.html", ".nojekyll"]) {
        committed.set(f, existsSync(join(at, f)) ? readFileSync(join(at, f), "utf8") : "<missing>");
      }
      return ok;
    }
    if (args[0] === "push") return { ...ok, ...(pushes.shift() ?? {}) };
    return ok;
  };
  let clock = 0;
  const deps: Deps = {
    git,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      return opts.fetchFn ? opts.fetchFn(String(url), init) : new Response("<title>x</title>", { status: 200 });
    }) as typeof fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    env: opts.env ?? {},
    cwd,
    tmpRoot: tmpdir(),
    out: (l) => out.push(l),
  };
  return { cwd, deps, gitCalls, out, fetchCalls, trees, committed };
}

const base = ["--log", LOG, "--pages-url", PAGES, "--wait-sec", "60", "--poll-sec", "10"];
const pushes = (h: Harness) => h.gitCalls.filter((c) => c.args[0] === "push");
const liveFetch = async (url: string): Promise<Response> => {
  const html = readFileSync(join(h0.cwd, "runs", "2026-12-19", "index.html"), "utf8");
  return url.endsWith("index.html") ? new Response(html, { status: 200 }) : new Response("ok");
};
let h0: Harness;

function withHarness(opts: Opts, fn: (h: Harness) => Promise<void>): () => Promise<void> {
  return async () => {
    const h = harness(opts);
    h0 = h;
    try {
      await fn(h);
    } finally {
      rmSync(h.cwd, { recursive: true, force: true });
    }
  };
}

test("arguments: defaults, overrides and rejections", () => {
  const a = parsePublishArgs(["--log", "runs/x.jsonl"]);
  assert.equal(a.pagesBranch, "gh-pages");
  assert.equal(a.pagesUrl, "https://akshxnsh.github.io/sundown/");
  assert.equal(a.waitSec, 600);
  assert.equal(a.pollSec, 15);
  assert.equal(a.dryRun, false);
  assert.equal(parsePublishArgs(["--log", "a.jsonl", "--pages-url", "https://p.example/s"]).pagesUrl, "https://p.example/s/");
  const bad = [
    [],
    ["--log", "a.jsonl", "--wait-sec", "0"],
    ["--log", "a.jsonl", "--poll-sec", "x"],
    ["--log", "a.jsonl", "--pages-url", "http://p.example/"],
    ["--log", "a.jsonl", "--pages-branch", "-x"],
    ["--log", "a.jsonl", "--repo-url", "https://example.com/o/r"],
    ["--log", "a.jsonl", "--nope"],
  ];
  for (const argv of bad) assert.throws(() => parsePublishArgs(argv), (e: { code?: number }) => e.code === 2, argv.join(" "));
});

test("unsafe branch names exit 2 before any git call", withHarness({}, async (h) => {
  const long = "a".repeat(101);
  for (const b of ["-x", "--upload-pack=x", "a..b", "a b", "a;b", "$(x)", "a//b", "a/", "a.lock", "a/.b", "", long]) {
    assert.equal(await runPublish([...base, "--pages-branch", b], h.deps), 2, JSON.stringify(b));
  }
  assert.equal(h.gitCalls.length, 0);
}));

test("execGit refuses option-like arguments outside the literal allow-list", () => {
  assert.doesNotThrow(() => assertSafeGitArgs(["reset", "--hard", "refs/remotes/origin/x", "--"]));
  assert.throws(() => assertSafeGitArgs(["push", "origin", "--upload-pack=x"]), /option/);
  assert.throws(() => assertSafeGitArgs(["fetch", "-x"]), /option/);
});

test("git is resolved by absolute path, never by bare name", () => {
  assert.equal(resolveGitExe((p) => p === "/usr/bin/git"), "/usr/bin/git");
  assert.throws(() => resolveGitExe(() => false), /not found/);
  const saved = process.env.GIT_EXE;
  process.env.GIT_EXE = "/opt/g/git";
  try {
    assert.equal(resolveGitExe((p) => p === "/opt/g/git" || p === "/usr/bin/git"), "/usr/bin/git");
  } finally {
    if (saved === undefined) delete process.env.GIT_EXE;
    else process.env.GIT_EXE = saved;
  }
});

test("a pages branch other than gh-pages exits 2 before any git call", withHarness({}, async (h) => {
  for (const b of ["gh-pages2", "docs", "feature/x"]) {
    assert.equal(await runPublish([...base, "--pages-branch", b], h.deps), 2, b);
  }
  assert.equal(h.gitCalls.length, 0);
  assert.match(h.out[0]!, /unsupported pages branch/);
}));

test("bad arguments exit 2 and the default branch is refused", withHarness({}, async (h) => {
  assert.equal(await runPublish(["--wat"], h.deps), 2);
  assert.equal(await runPublish([...base, "--pages-branch", "main"], h.deps), 2);
  assert.equal(await runPublish([...base, "--pages-branch", "master"], h.deps), 2);
  assert.equal(pushes(h).length, 0);
}));

test("the repo's detected default branch is refused too", withHarness({ defaultBranch: "trunk" }, async (h) => {
  assert.equal(await runPublish([...base, "--pages-branch", "trunk"], h.deps), 2);
  assert.equal(h.trees.length, 0);
}));

test("publish: worktree, copy, root index, commit, push of the pages branch only, cleanup", withHarness({ env: {} }, async (h) => {
  h.deps.fetch = liveFetch as typeof fetch;
  const code = await runPublish(base, h.deps);
  assert.equal(code, 0, h.out.join("\n"));
  const names = h.gitCalls.map((c) => c.args[0]);
  assert.ok(names.indexOf("fetch") < names.indexOf("worktree"));
  const commit = h.gitCalls.find((c) => c.args.includes("commit"))!;
  assert.ok(commit.args.includes("user.name=Sundown") && commit.args.includes("user.email=noreply@users.noreply.github.com"));
  assert.ok(commit.args.includes("Publish night 2026-12-19"));
  assert.equal(commit.cwd, h.trees[0]);
  assert.notEqual(commit.cwd, h.cwd);
  assert.deepEqual(pushes(h).map((c) => c.args), [["push", "origin", "HEAD:refs/heads/gh-pages"]]);
  for (const f of ["runs/2026-12-19/index.html", "runs/2026-12-19/log.html", "runs/2026-12-19/run-aaaa-1.jsonl", "runs/2026-12-19/night.json"]) {
    assert.notEqual(h.committed.get(f), "<missing>", f);
  }
  assert.equal(h.committed.get(".nojekyll"), "");
  const idx = h.committed.get("index.html")!;
  assert.ok(idx.includes('href="runs/2026-12-19/"') && idx.includes('href="runs/2026-12-18/"') && idx.includes('href="runs/2026-12-17/"'));
  assert.ok(idx.indexOf("2026-12-19") < idx.indexOf("2026-12-18") && idx.indexOf("2026-12-18") < idx.indexOf("2026-12-17"));
  assert.ok(h.gitCalls.some((c) => c.args[0] === "worktree" && c.args[1] === "remove"));
  assert.equal(existsSync(h.trees[0]!), false);
  const slack = readFileSync(join(h.cwd, "runs", "2026-12-19", "slack.txt"), "utf8");
  assert.ok(slack.includes(`${PAGES}runs/2026-12-19/`));
  assert.deepEqual(JSON.parse(h.out.at(-1)!), { ok: true, published: true, pageUrl: `${PAGES}runs/2026-12-19/`, slack: "skipped" });
}));

test("a missing pages branch starts from an orphan commit", withHarness({ branchExists: false }, async (h) => {
  h.deps.fetch = liveFetch as typeof fetch;
  assert.equal(await runPublish(base, h.deps), 0, h.out.join("\n"));
  assert.ok(h.gitCalls.some((c) => c.args[0] === "checkout" && c.args[1] === "--orphan"));
  assert.ok(h.gitCalls.some((c) => c.args[0] === "branch" && c.args[1] === "-D"));
  assert.equal(pushes(h).length, 1);
}));

test("ls-remote failure exits 1 and pushes nothing", withHarness({ lsRemoteFails: true }, async (h) => {
  assert.equal(await runPublish(base, h.deps), 1);
  assert.equal(pushes(h).length, 0);
  assert.ok(!h.gitCalls.some((c) => c.args[0] === "checkout" && c.args[1] === "--orphan"));
}));

test("an existing branch whose fetch fails exits 1 and pushes nothing", withHarness({ fetchFails: true }, async (h) => {
  assert.equal(await runPublish(base, h.deps), 1);
  assert.equal(pushes(h).length, 0);
  assert.ok(!h.gitCalls.some((c) => c.args[0] === "worktree"));
}));

test("a rejected push is refetched, replayed and retried; other branches are never pushed", withHarness({
  pushResults: [{ code: 1, stderr: "! [rejected] HEAD -> gh-pages (non-fast-forward)" }, { code: 1, stderr: "rejected (fetch first)" }, {}],
}, async (h) => {
  h.deps.fetch = liveFetch as typeof fetch;
  assert.equal(await runPublish(base, h.deps), 0, h.out.join("\n"));
  assert.equal(pushes(h).length, 3);
  assert.equal(h.gitCalls.filter((c) => c.args.includes("commit")).length, 3);
  assert.ok(h.gitCalls.some((c) => c.args[0] === "reset" && c.args[1] === "--hard"));
  for (const p of pushes(h)) assert.deepEqual(p.args, ["push", "origin", "HEAD:refs/heads/gh-pages"]);
  assert.ok(!pushes(h).some((c) => c.args.some((x) => x.startsWith("--force") || x === "-f" || x.startsWith("+"))));
}));

test("push gives up after 3 retries with exit 1 and no Slack", withHarness({
  env: { SLACK_WEBHOOK_URL: SECRET },
  pushResults: Array.from({ length: 6 }, () => ({ code: 1, stderr: "rejected non-fast-forward" })),
}, async (h) => {
  assert.equal(await runPublish(base, h.deps), 1);
  assert.equal(pushes(h).length, 4);
  assert.equal(h.fetchCalls.length, 0);
}));

test("dry-run pushes nothing, polls nothing, posts nothing", withHarness({ env: { SLACK_WEBHOOK_URL: SECRET } }, async (h) => {
  assert.equal(await runPublish([...base, "--dry-run"], h.deps), 0, h.out.join("\n"));
  assert.equal(pushes(h).length, 0);
  assert.equal(h.fetchCalls.length, 0);
  assert.ok(h.out.some((l) => l.includes("dry-run: would push gh-pages")));
  assert.equal(JSON.parse(h.out.at(-1)!).published, false);
  assert.ok(!h.out.join("\n").includes("SECRETSECRET"));
}));

test("wait loop succeeds after two polls", withHarness({ env: { SLACK_WEBHOOK_URL: SECRET } }, async (h) => {
  let polls = 0;
  h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    h.fetchCalls.push({ url: String(url), init });
    if (String(url).startsWith("https://hooks.slack.com/")) return new Response("ok", { status: 200 });
    polls += 1;
    if (polls < 3) return new Response("not found", { status: 404 });
    return new Response(readFileSync(join(h.cwd, "runs", "2026-12-19", "index.html"), "utf8"), { status: 200 });
  }) as typeof fetch;
  assert.equal(await runPublish(base, h.deps), 0, h.out.join("\n"));
  assert.equal(polls, 3);
  assert.equal(h.fetchCalls[0]!.url, `${PAGES}runs/2026-12-19/index.html`);
  const post = h.fetchCalls.at(-1)!;
  assert.equal(post.url, SECRET);
  assert.equal(post.init?.method, "POST");
  assert.deepEqual(post.init?.headers, { "content-type": "application/json" });
  assert.ok((JSON.parse(String(post.init?.body)) as { text: string }).text.startsWith("Sundown nightly report 2026-12-19"));
  assert.equal(JSON.parse(h.out.at(-1)!).slack, "posted");
  assert.ok(!h.out.join("\n").includes("SECRETSECRET"));
}));

test("a page without the night's title is not live; timeout exits 3 and never posts", withHarness({ env: { SLACK_WEBHOOK_URL: SECRET } }, async (h) => {
  h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    h.fetchCalls.push({ url: String(url), init });
    return new Response("<title>old page</title>", { status: 200 });
  }) as typeof fetch;
  assert.equal(await runPublish(base, h.deps), 3);
  assert.ok(h.fetchCalls.length >= 2);
  assert.ok(h.fetchCalls.every((c) => c.url.endsWith("runs/2026-12-19/index.html")));
  assert.equal(JSON.parse(h.out.at(-1)!).slack, "skipped");
  assert.ok(!h.out.join("\n").includes("SECRETSECRET"));
}));

test("Slack is skipped without the env var", withHarness({ env: { SLACK_WEBHOOK_URL: "" } }, async (h) => {
  h.deps.fetch = liveFetch as typeof fetch;
  assert.equal(await runPublish(base, h.deps), 0);
  assert.ok(h.out.includes("Slack skipped: SLACK_WEBHOOK_URL not set"));
}));

test("a bad webhook url exits 2 without echoing it or publishing", withHarness({ env: { SLACK_WEBHOOK_URL: "https://evil.example/hooks.slack.com/SECRETSECRET" } }, async (h) => {
  assert.equal(await runPublish(base, h.deps), 2);
  assert.ok(!h.out.join("\n").includes("SECRETSECRET"));
  assert.equal(pushes(h).length, 0);
}));

test("Slack failures exit 4 and never print the webhook url", withHarness({ env: { SLACK_WEBHOOK_URL: SECRET } }, async (h) => {
  for (const mode of ["http", "network"]) {
    h.out.length = 0;
    h.deps.fetch = (async (url: string | URL | Request) => {
      if (String(url) === SECRET) {
        if (mode === "network") throw new Error(`connect failed ${SECRET}`);
        return new Response("no", { status: 500, headers: { "x-secret": "SECRETSECRET" } });
      }
      return new Response(readFileSync(join(h.cwd, "runs", "2026-12-19", "index.html"), "utf8"), { status: 200 });
    }) as typeof fetch;
    assert.equal(await runPublish(base, h.deps), 4, mode);
    assert.equal(JSON.parse(h.out.at(-1)!).slack, "failed");
    assert.ok(!h.out.join("\n").includes("SECRETSECRET"), mode);
  }
}));
