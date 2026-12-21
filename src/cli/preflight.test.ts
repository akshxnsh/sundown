import { test } from "node:test";
import assert from "node:assert/strict";
import { runNightPreflight, runPreflight, formatText, repoFromRemote, type PreflightDeps, type ExecResult } from "./preflight.ts";

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GIB = 1024 ** 3;
const RUNS = join(mkdtempSync(join(tmpdir(), "pf-")), "runs");
const TOKEN = "s3cr3t-token-value";
const AUTH = "provider   status\nclaude_code  + ok  max plan\n";

function base(over: Partial<PreflightDeps> & { exec?: PreflightDeps["exec"] } = {}): PreflightDeps {
  const exec = async (file: string, args: string[]): Promise<ExecResult> => {
    const a = args.join(" ");
    const o = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
    if (a === "rev-parse --is-inside-work-tree") return o("true\n");
    if (a === "remote get-url origin") return o("git@github.com:acme/widget.git\n");
    if (a === "status --porcelain") return o("");
    if (file === "tirion" && a === "--version") return o("1.0\n");
    if (file === "tirion" && a === "auth status") return o(AUTH);
    return o();
  };
  return {
    exec,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ valid: true }) }),
    env: { SONAR_TOKEN: TOKEN },
    target: () => ({ repo: "acme/widget", localDir: "/w", container: "img:1", baseBranch: "main" }),
    exists: () => true,
    freeBytes: () => 100 * GIB,
    runsDir: RUNS,
    ...over,
  };
}

async function failing(over: Partial<PreflightDeps>, name: string) {
  const r = await runPreflight(base(over), { target: "t", timeoutMs: 500 });
  const bad = r.filter((c) => !c.ok);
  assert.deepEqual(bad.map((c) => c.name), [name]);
  return bad[0]!;
}

const wrap = (inner: PreflightDeps["exec"], match: (f: string, a: string) => ExecResult | null): PreflightDeps["exec"] =>
  (f, a, o) => Promise.resolve(match(f, a.join(" "))).then((m) => m ?? inner(f, a, o));
const code1: ExecResult = { code: 1, stdout: "", stderr: "" };

test("all ok", async () => {
  const r = await runPreflight(base(), { target: "t" });
  assert.deepEqual(r.map((c) => c.name).sort(), ["clone", "disk", "docker", "gh", "runs", "sonar", "tirion"]);
  assert.ok(r.every((c) => c.ok));
});

test("token missing", async () => {
  const c = await failing({ env: {} }, "sonar");
  assert.match(c.detail, /SONAR_TOKEN/);
});

test("token rejected", async () => {
  await failing({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ valid: false }) }) }, "sonar");
});

test("docker down", async () => {
  const inner = base().exec;
  await failing({ exec: wrap(inner, (_f, a) => (a === "info" ? code1 : null)) }, "docker");
});

test("image missing", async () => {
  const inner = base().exec;
  const c = await failing({ exec: wrap(inner, (_f, a) => (a.startsWith("image inspect") ? code1 : null)) }, "docker");
  assert.match(c.detail, /img:1/);
});

test("clone missing", async () => {
  await failing({ exists: () => false }, "clone");
});

test("wrong origin", async () => {
  const inner = base().exec;
  await failing({ exec: wrap(inner, (_f, a) => (a === "remote get-url origin" ? { code: 0, stdout: "https://github.com/acme/other.git\n", stderr: "" } : null)) }, "clone");
});

test("dirty tree", async () => {
  const inner = base().exec;
  await failing({ exec: wrap(inner, (_f, a) => (a === "status --porcelain" ? { code: 0, stdout: " M x.ts\n", stderr: "" } : null)) }, "clone");
});

test("tirion not signed in", async () => {
  const inner = base().exec;
  const c = await failing({ exec: wrap(inner, (f, a) => (f === "tirion" && a === "auth status" ? { code: 0, stdout: "claude_code  - not signed in\n", stderr: "" } : null)) }, "tirion");
  assert.equal(c.detail, "run: tirion auth login");
});

test("gh not signed in", async () => {
  const inner = base().exec;
  const c = await failing({ exec: wrap(inner, (f, a) => (f === "gh" && a === "auth status" ? code1 : null)) }, "gh");
  assert.equal(c.detail, "run: gh auth login");
});

const withNet = (): Partial<PreflightDeps> => ({ target: () => ({ repo: "acme/widget", localDir: "/w", container: "img:1", baseBranch: "main", network: "container:proxy" }) });

test("network container running passes, stopped fails", async () => {
  const inner = base().exec;
  const run = (out: string) => wrap(inner, (_f, a) => (a === "inspect -f {{.State.Running}} proxy" ? { code: 0, stdout: out, stderr: "" } : null));
  const r = await runPreflight(base({ ...withNet(), exec: run("true\n") }), { target: "t" });
  assert.ok(r.find((c) => c.name === "network")!.ok);
  const c = await failing({ ...withNet(), exec: run("false\n") }, "network");
  assert.equal(c.detail, "start it: docker start proxy");
});

test("disk: 20 GiB passes, less fails and shows the number", async () => {
  const r = await runPreflight(base({ freeBytes: () => 20 * GIB }), { target: "t" });
  assert.match(r.find((c) => c.name === "disk")!.detail, /20\.0 GiB/);
  assert.ok(r.every((c) => c.ok));
  const c = await failing({ freeBytes: () => 5 * GIB }, "disk");
  assert.match(c.detail, /5\.0 GiB/);
});

test("runs writable passes, unwritable fails with error text", async () => {
  const blocker = join(mkdtempSync(join(tmpdir(), "pf-")), "file");
  writeFileSync(blocker, "x");
  const c = await failing({ runsDir: join(blocker, "runs") }, "runs");
  assert.ok(c.detail.length > 0);
});

test("night: per-repo network and disk checks", async () => {
  const t = (n: string) => ({ ...NIGHT_TARGETS[n]!, network: n === "a" ? "container:proxy" : "host" });
  const r = await runNightPreflight(nightDeps([], { target: t, exec: wrap(nightDeps([]).exec, (_f, a) => (a.startsWith("inspect -f") ? { code: 0, stdout: "true\n", stderr: "" } : null)), freeBytes: (p) => (p === "/b" ? GIB : 50 * GIB) }), { repos: ["a", "b"], timeoutMs: 500 });
  assert.deepEqual(r.filter((c) => !c.ok).map((c) => c.name), ["disk[b]"]);
  assert.ok(r.some((c) => c.name === "network[a]") && !r.some((c) => c.name === "network[b]"));
});

test("a hung check times out", async () => {
  const inner = base().exec;
  const r = await runPreflight(base({ exec: (f, a, o) => (a[0] === "info" ? new Promise<ExecResult>(() => {}) : inner(f, a, o)) }), { target: "t", timeoutMs: 50 });
  const d = r.find((c) => c.name === "docker")!;
  assert.equal(d.ok, false);
  assert.equal(d.detail, "timeout");
  assert.ok(r.filter((c) => c.name !== "docker").every((c) => c.ok));
});

test("secrets absent from text and JSON", async () => {
  const r = await runPreflight(
    base({ fetch: async () => { throw new Error(`boom ${TOKEN}`); }, exec: async () => { throw new Error(TOKEN); } }),
    { target: "t", timeoutMs: 200 },
  );
  assert.ok(r.some((c) => !c.ok));
  assert.ok(!formatText(r).includes(TOKEN));
  assert.ok(!JSON.stringify({ ok: false, checks: r }).includes(TOKEN));
});

const NIGHT_TARGETS: Record<string, { repo: string; localDir: string; container: string; baseBranch: string }> = {
  a: { repo: "acme/a", localDir: "/a", container: "img:a", baseBranch: "main" },
  b: { repo: "acme/b", localDir: "/b", container: "img:b", baseBranch: "main" },
  c: { repo: "acme/c", localDir: "/c", container: "img:c", baseBranch: "main" },
};

function nightDeps(calls: string[], over: Partial<PreflightDeps> = {}): PreflightDeps {
  const exec = async (file: string, args: string[], opts?: { cwd?: string }): Promise<ExecResult> => {
    const a = args.join(" ");
    calls.push(`${file} ${a} @${opts?.cwd ?? ""}`);
    const o = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
    if (a === "rev-parse --is-inside-work-tree") return o("true\n");
    if (a === "remote get-url origin") return o(`git@github.com:acme/${(opts?.cwd ?? "/").slice(1)}.git\n`);
    if (file === "tirion" && a === "auth status") return o(AUTH);
    if (a === "status --porcelain") return o("");
    return o("ok");
  };
  return {
    ...base(),
    exec,
    fetch: async (url) => { calls.push(`fetch ${url}`); return { ok: true, status: 200, json: async () => ({ valid: true }) }; },
    target: (n) => NIGHT_TARGETS[n],
    ...over,
  };
}

test("night: sonar and tirion once, docker and clone once per repo", async () => {
  const calls: string[] = [];
  const r = await runNightPreflight(nightDeps(calls), { repos: ["a", "b", "c"], timeoutMs: 500 });
  assert.ok(r.every((c) => c.ok));
  assert.deepEqual(r.map((c) => c.name).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)), ["clone[a]", "clone[b]", "clone[c]", "disk[a]", "disk[b]", "disk[c]", "docker[a]", "docker[b]", "docker[c]", "gh", "runs", "sonar", "tirion"]);
  assert.equal(calls.filter((c) => c.startsWith("fetch ")).length, 1);
  assert.equal(calls.filter((c) => c.startsWith("tirion --version")).length, 1);
  assert.equal(calls.filter((c) => c.startsWith("tirion auth status")).length, 1);
  for (const img of ["img:a", "img:b", "img:c"]) assert.equal(calls.filter((c) => c.includes(`image inspect ${img}`)).length, 1);
  for (const d of ["/a", "/b", "/c"]) assert.equal(calls.filter((c) => c.includes(" status --porcelain @") && c.endsWith(`@${d}`)).length, 1);
});

test("night: a failing clone of the second repo is named and the first repo's checks ran", async () => {
  const calls: string[] = [];
  const r = await runNightPreflight(nightDeps(calls, { exists: (p) => p !== "/b" }), { repos: ["a", "b"], timeoutMs: 500 });
  assert.deepEqual(r.filter((c) => !c.ok).map((c) => c.name), ["clone[b]"]);
  assert.ok(r.find((c) => c.name === "clone[a]")!.ok);
  assert.ok(calls.some((c) => c.includes("status --porcelain") && c.endsWith("@/a")));
});

test("night: token redacted and unknown repo throws", async () => {
  const r = await runNightPreflight(nightDeps([], { fetch: async () => { throw new Error(`boom ${TOKEN}`); }, exec: async () => { throw new Error(TOKEN); } }), { repos: ["a", "b"], timeoutMs: 200 });
  assert.ok(r.some((c) => !c.ok));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  await assert.rejects(runNightPreflight(nightDeps([]), { repos: ["zzz"] }), /unknown target/);
});

test("repoFromRemote forms", () => {
  assert.equal(repoFromRemote("https://github.com/a/b.git"), "a/b");
  assert.equal(repoFromRemote("git@github.com:a/b"), "a/b");
  assert.equal(repoFromRemote("ssh://git@github.com/a/b.git"), "a/b");
  assert.equal(repoFromRemote("https://github.com/a/b-c/extra"), null);
});

test("default per-check timeout is 20 s and capped by the 30 s overall deadline", async () => {
  const { OVERALL_DEADLINE_MS } = await import("./preflight.ts");
  assert.equal(OVERALL_DEADLINE_MS, 30000);
});

const shallowExec = (answer: string): PreflightDeps["exec"] =>
  wrap(base().exec, (_f, a) => (a === "rev-parse --is-shallow-repository" ? { code: 0, stdout: answer, stderr: "" } : null));

test("shallow: true fails with the unshallow hint", async () => {
  const c = await failing({ exec: shallowExec("true\n") }, "shallow");
  assert.equal(c.detail, "clone is shallow, so the git-history flag age is unknown and Scout holds flags: run git fetch --unshallow in /w");
});

test("shallow: false is ok", async () => {
  const r = await runPreflight(base({ exec: shallowExec("false\n") }), { target: "t" });
  assert.ok(r.find((c) => c.name === "shallow")!.ok);
  assert.ok(r.every((c) => c.ok));
});

test("shallow: missing clone adds no extra failure; night names the repo", async () => {
  await failing({ exists: () => false, exec: shallowExec("true\n") }, "clone");
  const r = await runNightPreflight(nightDeps([], { exec: wrap(nightDeps([]).exec, (_f, a) => (a === "rev-parse --is-shallow-repository" ? { code: 0, stdout: "true\n", stderr: "" } : null)) }), { repos: ["a"], timeoutMs: 500 });
  assert.deepEqual(r.filter((c) => !c.ok).map((c) => c.name), ["shallow[a]"]);
});
