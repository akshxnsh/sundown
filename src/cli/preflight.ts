// Preflight: verify sonar token, docker, local clone and tirion sign-in before a run. No model calls; the token is never printed.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DOCKER_BIN, GIT_BIN } from "../tools/bins.ts";
import { loadNightConfig, loadTargets, type TargetConfig, type Targets } from "../targets/config.ts";

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface FetchLike {
  (url: string, init: { headers: Record<string, string> }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
}
export interface PreflightDeps {
  /** Run a program without a shell; resolves with the exit code, rejects when it cannot start. */
  exec(file: string, args: string[], opts?: { cwd?: string }): Promise<ExecResult>;
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  /** Target config by name; undefined when unknown. */
  target(name: string): Pick<TargetConfig, "repo" | "localDir" | "container" | "baseBranch" | "network"> | undefined;
  exists(path: string): boolean;
  /** Free bytes on the drive holding path; defaults to statfsSync (bavail * bsize). */
  freeBytes?(path: string): number;
  /** Directory that must be writable; defaults to ./runs. */
  runsDir?: string;
}
export interface CheckResult { name: string; ok: boolean; detail: string }

const ok = (detail = ""): { ok: boolean; detail: string } => ({ ok: true, detail });
const fail = (detail: string): { ok: boolean; detail: string } => ({ ok: false, detail });
const TIMEOUT = Symbol("timeout");
/** Checks run concurrently, so no check may outlive this overall deadline. */
export const OVERALL_DEADLINE_MS = 30000;

/** owner/name from an https or ssh GitHub remote URL, else null. */
export function repoFromRemote(url: string): string | null {
  const u = url.trim();
  const m = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u);
  return m ? m[1]! : null;
}

async function checkSonar(d: PreflightDeps): Promise<{ ok: boolean; detail: string }> {
  const token = d.env.SONAR_TOKEN;
  if (!token) return fail("SONAR_TOKEN is not set");
  let res;
  try {
    res = await d.fetch("https://sonarcloud.io/api/authentication/validate", { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return fail("network error");
  }
  if (!res.ok) return fail(`HTTP ${res.status}`);
  let body: unknown;
  try { body = await res.json(); } catch { return fail("unreadable response"); }
  return (body as { valid?: unknown } | null)?.valid === true ? ok("token valid") : fail("token rejected");
}

async function tryExec(d: PreflightDeps, file: string, args: string[], cwd?: string): Promise<ExecResult | null> {
  try { return await d.exec(file, args, cwd ? { cwd } : undefined); } catch { return null; }
}

async function checkDocker(d: PreflightDeps, container: string): Promise<{ ok: boolean; detail: string }> {
  const info = await tryExec(d, DOCKER_BIN, ["info"]);
  if (!info || info.code !== 0) return fail("docker is not running (docker info failed)");
  if (!container) return ok("docker running");
  const img = await tryExec(d, DOCKER_BIN, ["image", "inspect", container]);
  if (!img || img.code !== 0) return fail(`image ${container} not found`);
  return ok(`docker running, image ${container} present`);
}

async function checkClone(d: PreflightDeps, t: { repo: string; localDir: string }): Promise<{ ok: boolean; detail: string }> {
  const dir = t.localDir;
  if (!d.exists(dir)) return fail(`${dir} does not exist`);
  const wt = await tryExec(d, GIT_BIN, ["rev-parse", "--is-inside-work-tree"], dir);
  if (!wt || wt.code !== 0 || wt.stdout.trim() !== "true") return fail(`${dir} is not a git work tree`);
  const origin = await tryExec(d, GIT_BIN, ["remote", "get-url", "origin"], dir);
  if (!origin || origin.code !== 0) return fail("no origin remote");
  const repo = repoFromRemote(origin.stdout);
  if (repo !== t.repo) return fail(`origin is not ${t.repo}`);
  const st = await tryExec(d, GIT_BIN, ["status", "--porcelain"], dir);
  if (!st || st.code !== 0) return fail("git status failed");
  if (st.stdout.trim() !== "") return fail("working tree is dirty");
  return ok(`clean clone of ${t.repo}`);
}

const SHALLOW_SKIP = "shallow: not reported";

/** Skipped (no result) when the clone is missing or git gives no clear true/false; the clone check owns those. */
async function checkShallow(d: PreflightDeps, t: { localDir: string }): Promise<{ ok: boolean; detail: string }> {
  const dir = t.localDir;
  if (!d.exists(dir)) return ok(SHALLOW_SKIP);
  const r = await tryExec(d, GIT_BIN, ["rev-parse", "--is-shallow-repository"], dir);
  const out = r && r.code === 0 ? r.stdout.trim() : "";
  if (out === "true") return fail(`clone is shallow, so the git-history flag age is unknown and Scout holds flags: run git fetch --unshallow in ${dir}`);
  return out === "false" ? ok("clone is complete") : ok(SHALLOW_SKIP);
}

async function shallowResults(d: PreflightDeps, name: string, ms: number, t: { localDir: string }): Promise<CheckResult[]> {
  const r = await withTimeout(name, ms, () => checkShallow(d, t));
  return r.detail === SHALLOW_SKIP ? [] : [r];
}

async function checkTirion(d: PreflightDeps): Promise<{ ok: boolean; detail: string }> {
  const bad = fail("run: tirion auth login");
  const v = await tryExec(d, "tirion", ["--version"]);
  if (!v || v.code !== 0) return bad;
  const a = await tryExec(d, "tirion", ["auth", "status"]);
  if (!a || a.code !== 0) return bad;
  const signedIn = a.stdout.split(/\r?\n/).some((l) => /\b(claude_code|claude-plan)\b/.test(l) && /(^|\s)\+ ok/.test(l.slice(l.search(/\b(claude_code|claude-plan)\b/))));
  return signedIn ? ok("signed in") : bad;
}

async function checkGh(d: PreflightDeps): Promise<{ ok: boolean; detail: string }> {
  const r = await tryExec(d, "gh", ["auth", "status"]);
  return r && r.code === 0 ? ok("signed in") : fail("run: gh auth login");
}

async function checkNetwork(d: PreflightDeps, network: string): Promise<{ ok: boolean; detail: string }> {
  const name = network.slice("container:".length);
  const r = await tryExec(d, DOCKER_BIN, ["inspect", "-f", "{{.State.Running}}", name]);
  return r && r.code === 0 && r.stdout.trim() === "true" ? ok(`container ${name} running`) : fail(`start it: docker start ${name}`);
}

export const MIN_FREE_BYTES = 20 * 1024 ** 3;
const defaultFreeBytes = (p: string): number => { const s = statfsSync(resolve(p)); return Number(s.bavail) * Number(s.bsize); };

function checkDisk(d: PreflightDeps, dir: string): { ok: boolean; detail: string } {
  const free = (d.freeBytes ?? defaultFreeBytes)(dir);
  const gib = `${(free / 1024 ** 3).toFixed(1)} GiB free`;
  return free >= MIN_FREE_BYTES ? ok(gib) : fail(`${gib} on ${dir}, need 20 GiB`);
}

function checkRuns(d: PreflightDeps): { ok: boolean; detail: string } {
  const dir = d.runsDir ?? resolve("runs");
  const file = join(dir, `.preflight-${process.pid}-${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "ok");
    unlinkSync(file);
    return ok(`${dir} writable`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "runs/ not writable");
  }
}

async function withTimeout(name: string, ms: number, run: () => Promise<{ ok: boolean; detail: string }>): Promise<CheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), ms); });
  try {
    const r = await Promise.race([run(), timeout]);
    return r === TIMEOUT ? { name, ok: false, detail: "timeout" } : { name, ...r };
  } catch {
    return { name, ok: false, detail: "check failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function runPreflight(deps: PreflightDeps, opts: { target: string; timeoutMs?: number }): Promise<CheckResult[]> {
  const t = deps.target(opts.target);
  if (!t) throw new Error(`unknown target ${JSON.stringify(opts.target)}`);
  const ms = opts.timeoutMs ?? 20000;
  const each = Math.min(ms, OVERALL_DEADLINE_MS);
  const results = (await Promise.all([
    shallowResults(deps, "shallow", each, t),
    withTimeout("sonar", each, () => checkSonar(deps)),
    withTimeout("docker", each, () => checkDocker(deps, t.container)),
    withTimeout("clone", each, () => checkClone(deps, t)),
    withTimeout("tirion", each, () => checkTirion(deps)),
    withTimeout("gh", each, () => checkGh(deps)),
    ...(t.network?.startsWith("container:") ? [withTimeout("network", each, () => checkNetwork(deps, t.network!))] : []),
    withTimeout("disk", each, async () => checkDisk(deps, t.localDir)),
    withTimeout("runs", each, async () => checkRuns(deps)),
  ])).flat();
  const token = deps.env.SONAR_TOKEN;
  return token ? results.map((r) => ({ ...r, detail: r.detail.split(token).join("***") })) : results;
}

/** Night mode: Sonar and Tirion once; Docker image and clone checks per repo, all concurrently under the same deadline. */
export async function runNightPreflight(deps: PreflightDeps, opts: { repos: string[]; timeoutMs?: number }): Promise<CheckResult[]> {
  const ts = opts.repos.map((r) => {
    const t = deps.target(r);
    if (!t) throw new Error(`unknown target ${JSON.stringify(r)}`);
    return { name: r, t };
  });
  const ms = opts.timeoutMs ?? 20000;
  const each = Math.min(ms, OVERALL_DEADLINE_MS);
  const results = (await Promise.all([
    ...ts.map(({ name, t }) => shallowResults(deps, `shallow[${name}]`, each, t)),
    withTimeout("sonar", each, () => checkSonar(deps)),
    ...ts.map(({ name, t }) => withTimeout(`docker[${name}]`, each, () => checkDocker(deps, t.container))),
    ...ts.map(({ name, t }) => withTimeout(`clone[${name}]`, each, () => checkClone(deps, t))),
    withTimeout("tirion", each, () => checkTirion(deps)),
    withTimeout("gh", each, () => checkGh(deps)),
    ...ts.filter(({ t }) => t.network?.startsWith("container:")).map(({ name, t }) => withTimeout(`network[${name}]`, each, () => checkNetwork(deps, t.network!))),
    ...ts.map(({ name, t }) => withTimeout(`disk[${name}]`, each, async () => checkDisk(deps, t.localDir))),
    withTimeout("runs", each, async () => checkRuns(deps)),
  ])).flat();
  const token = deps.env.SONAR_TOKEN;
  return token ? results.map((r) => ({ ...r, detail: r.detail.split(token).join("***") })) : results;
}

function realExec(file: string, args: string[], opts?: { cwd?: string }): Promise<ExecResult> {
  return new Promise((res, rej) => {
    execFile(file, args, { cwd: opts?.cwd, windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err && typeof (err as NodeJS.ErrnoException).code !== "number") return rej(new Error("exec failed"));
      res({ code: err ? ((err as NodeJS.ErrnoException).code as unknown as number) : 0, stdout, stderr });
    });
  });
}

export function formatText(results: CheckResult[]): string {
  const lines = results.map((r) => (r.ok ? `ok ${r.name}` : `FAIL ${r.name}: ${r.detail}`));
  const bad = results.filter((r) => !r.ok).length;
  lines.push(bad === 0 ? "preflight: all checks ok" : `preflight: ${bad} of ${results.length} checks failed`);
  return lines.join("\n");
}

/** Real-world deps (child processes, global fetch, process.env) for the given targets. */
export function realPreflightDeps(targets: Targets): PreflightDeps {
  return {
    exec: realExec,
    fetch: (url, init) => fetch(url, init),
    env: process.env,
    target: (n) => (Object.hasOwn(targets, n) ? targets[n] : undefined),
    exists: (p) => existsSync(resolve(p)),
  };
}

export async function main(argv: string[]): Promise<number> {
  const usage = "usage: node src/cli/preflight.ts (--target <name> | --night [--night-file f]) [--targets-file f] [--json]";
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { target: { type: "string" }, "targets-file": { type: "string" }, json: { type: "boolean" }, night: { type: "boolean" }, "night-file": { type: "string" } }, strict: true }));
  } catch {
    console.error(usage);
    return 2;
  }
  if (values.night ? values.target !== undefined : (!values.target || values["night-file"] !== undefined)) {
    console.error(usage);
    return 2;
  }
  let targets;
  try {
    targets = loadTargets(values["targets-file"] ?? "sundown.targets.yml");
  } catch (e) {
    console.error(`cannot load targets: ${e instanceof Error ? e.message : "error"}`);
    return 2;
  }
  let checks: CheckResult[];
  if (values.night) {
    let repos: string[];
    try {
      repos = loadNightConfig(values["night-file"] ?? "sundown.night.yml", targets).repos;
    } catch (e) {
      console.error(`cannot load night file: ${e instanceof Error ? e.message : "error"}`);
      return 2;
    }
    checks = await runNightPreflight(realPreflightDeps(targets), { repos });
  } else {
    if (!Object.hasOwn(targets, values.target!)) {
      console.error(`unknown target ${JSON.stringify(values.target)}; known: ${Object.keys(targets).join(", ")}`);
      return 2;
    }
    checks = await runPreflight(realPreflightDeps(targets), { target: values.target! });
  }
  const allOk = checks.every((c) => c.ok);
  console.log(values.json ? JSON.stringify({ ok: allOk, checks }) : formatText(checks));
  return allOk ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
