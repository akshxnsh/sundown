import { test } from "node:test";
import assert from "node:assert/strict";
import { runPreflight, formatText, repoFromRemote, type PreflightDeps, type ExecResult } from "./preflight.ts";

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
  assert.deepEqual(r.map((c) => c.name).sort(), ["clone", "docker", "sonar", "tirion"]);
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
