// Publish step: report -> Pages branch (temporary git worktree, never the working tree) -> wait until live -> Slack.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type { NightJson } from "../report/nightJson.ts";
import { renderIndex } from "../report/render.ts";
import { normalizeRepoUrl } from "../report/repoUrl.ts";
import { resolveInside } from "../validate.ts";
import { runReport } from "./report.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOG_NAME_RE = /^[\w.-]+\.jsonl$/;
const DEFAULT_PAGES_URL = "https://akshxnsh.github.io/sundown/";
const SLACK_PREFIX = "https://hooks.slack.com/";
const AUTHOR_NAME = "Sundown";
const AUTHOR_EMAIL = "noreply@users.noreply.github.com";
const PROTECTED_BRANCHES = ["main", "master"];
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const MAX_BRANCH_LEN = 100;
/** The only option-like arguments the code itself ever passes to git. */
const ALLOWED_GIT_FLAGS: ReadonlySet<string> = new Set(["--", "-c", "-A", "-r", "-f", "-m", "-D", "--detach", "--orphan", "--hard", "--quiet", "--ignore-unmatch", "--porcelain", "--heads", "--short", "--no-gpg-sign", "--force"]);
const MAX_PUSH_RETRIES = 3;
const SLACK_TIMEOUT_MS = 10_000;
const REMOTE = "origin";
const GIT_CANDIDATES = ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\bin\\git.exe", "/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

export class PublishError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** A branch name that passed the allow-list in parseBranch. */
export type Branch = string & { readonly __brand: "Branch" };
/** A YYYY-MM-DD date that passed the allow-list in parseDate. */
export type IsoDate = string & { readonly __brand: "IsoDate" };

export function parseBranch(raw: string): Branch {
  const bad =
    raw.length === 0 ||
    raw.length > MAX_BRANCH_LEN ||
    !BRANCH_RE.test(raw) ||
    raw.includes("..") ||
    raw.includes("//") ||
    raw.includes("/.") ||
    raw.endsWith("/") ||
    raw.endsWith(".") ||
    raw.endsWith(".lock") ||
    raw.includes(".lock/");
  if (bad) throw new PublishError(2, "--pages-branch is not a valid branch name");
  return raw as Branch;
}

export function parseDate(raw: string): IsoDate {
  if (!DATE_RE.test(raw)) throw new PublishError(2, "the night's date must be YYYY-MM-DD");
  return raw as IsoDate;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GitRunner = (args: string[], cwd: string) => Promise<GitResult>;

export interface Deps {
  git: GitRunner;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  env: Record<string, string | undefined>;
  /** Root for the log, runs/ and sundown.targets.yml. */
  cwd: string;
  /** Where the temporary worktree directory is created. */
  tmpRoot: string;
  out: (line: string) => void;
}

export interface Args {
  log: string;
  pagesBranch: Branch;
  pagesUrl: string;
  repoUrl?: string;
  dryRun: boolean;
  waitSec: number;
  pollSec: number;
}

interface State {
  published: boolean;
  pageUrl: string;
  slack: "posted" | "skipped" | "failed";
}

// ---------- arguments ----------

function positiveInt(v: string | undefined, def: number, name: string): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new PublishError(2, `${name} must be a positive integer`);
  return n;
}

function normalizePagesUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PublishError(2, "--pages-url must be an https url");
  }
  if (u.protocol !== "https:" || u.search !== "" || u.hash !== "" || u.username !== "" || u.password !== "") {
    throw new PublishError(2, "--pages-url must be a plain https url");
  }
  return u.href.endsWith("/") ? u.href : `${u.href}/`;
}

function parseRaw(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        log: { type: "string" },
        "pages-branch": { type: "string" },
        "pages-url": { type: "string" },
        "repo-url": { type: "string" },
        "dry-run": { type: "boolean" },
        "wait-sec": { type: "string" },
        "poll-sec": { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    }).values;
  } catch (e) {
    throw new PublishError(2, e instanceof Error ? e.message : "bad arguments");
  }
}

export function parsePublishArgs(argv: string[]): Args {
  const v = parseRaw(argv);
  if (!v.log) throw new PublishError(2, "missing required --log");
  const repoUrl = v["repo-url"];
  if (repoUrl !== undefined && normalizeRepoUrl(repoUrl) === null) throw new PublishError(2, "--repo-url must be an https github.com repository url");
  return {
    log: v.log,
    pagesBranch: parseBranch(v["pages-branch"] ?? "gh-pages"),
    pagesUrl: normalizePagesUrl(v["pages-url"] ?? DEFAULT_PAGES_URL),
    ...(repoUrl !== undefined ? { repoUrl } : {}),
    dryRun: v["dry-run"] === true,
    waitSec: positiveInt(v["wait-sec"], 600, "--wait-sec"),
    pollSec: positiveInt(v["poll-sec"], 15, "--poll-sec"),
  };
}

// ---------- git ----------

/** Absolute git executable: GIT_EXE, else the first existing well-known location. Never looked up through PATH. */
export function resolveGitExe(env: Record<string, string | undefined>, exists: (p: string) => boolean = existsSync): string {
  const fromEnv = env.GIT_EXE;
  if (fromEnv !== undefined && fromEnv !== "") {
    if (!isAbsolute(fromEnv) || !exists(fromEnv)) throw new PublishError(1, "GIT_EXE must be the absolute path of an existing git executable");
    return fromEnv;
  }
  const found = GIT_CANDIDATES.find((p) => exists(p));
  if (found === undefined) throw new PublishError(1, "git executable not found: set GIT_EXE to its absolute path");
  return found;
}

/** Refuses any argument that could be read as an option unless it is one of the fixed literal flags this code uses. */
export function assertSafeGitArgs(args: readonly string[]): void {
  for (const a of args) {
    if (a.startsWith("-") && !ALLOWED_GIT_FLAGS.has(a)) throw new PublishError(1, "refusing a git argument that looks like an option");
  }
}

export function execGit(gitExe: string): GitRunner {
  return (args, cwd) =>
    new Promise((res, rej) => {
      assertSafeGitArgs(args);
      execFile(gitExe, args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") rej(err);
        else res({ code: err ? (err.code as number) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });
}

// Argument builders: only validated values go in; refs are fully qualified and paths follow "--".
const headRef = (b: Branch): string => `refs/heads/${b}`;
const remoteRef = (b: Branch): string => `refs/remotes/${REMOTE}/${b}`;
const gitArgs = {
  symbolicRef: (): string[] => ["symbolic-ref", "--short", `refs/remotes/${REMOTE}/HEAD`],
  lsRemote: (b: Branch): string[] => ["ls-remote", "--heads", REMOTE, headRef(b)],
  fetch: (b: Branch): string[] => ["fetch", REMOTE, `+${headRef(b)}:${remoteRef(b)}`],
  worktreeAdd: (tree: string, ref: string): string[] => ["worktree", "add", "--detach", "--", tree, ref],
  worktreeRemove: (tree: string): string[] => ["worktree", "remove", "--force", "--", tree],
  orphan: (tmp: string): string[] => ["checkout", "--orphan", tmp],
  removeAll: (): string[] => ["rm", "-r", "-f", "--quiet", "--ignore-unmatch", "--", "."],
  deleteBranch: (tmp: string): string[] => ["branch", "-D", "--", tmp],
  addAll: (): string[] => ["add", "-A"],
  status: (): string[] => ["status", "--porcelain"],
  commit: (date: IsoDate): string[] => ["-c", `user.name=${AUTHOR_NAME}`, "-c", `user.email=${AUTHOR_EMAIL}`, "commit", "--no-gpg-sign", "-m", `Publish night ${date}`],
  push: (b: Branch): string[] => ["push", REMOTE, `HEAD:${headRef(b)}`],
  resetHard: (b: Branch): string[] => ["reset", "--hard", remoteRef(b), "--"],
};

function scrub(text: string): string {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return first.replace(/https?:\/\/[^@\s/]*@/g, "https://").slice(0, 200);
}

async function must(deps: Deps, args: string[], cwd: string): Promise<GitResult> {
  const r = await deps.git(args, cwd);
  if (r.code !== 0) throw new PublishError(1, `git ${args[0]} failed (exit ${r.code}): ${scrub(r.stderr)}`);
  return r;
}

async function defaultBranchOf(deps: Deps): Promise<string | undefined> {
  const r = await deps.git(gitArgs.symbolicRef(), deps.cwd);
  const name = r.stdout.trim();
  return r.code === 0 && name.startsWith(`${REMOTE}/`) ? name.slice(REMOTE.length + 1) : undefined;
}

async function guardBranch(deps: Deps, branch: Branch): Promise<void> {
  const def = await defaultBranchOf(deps);
  if (PROTECTED_BRANCHES.includes(branch) || branch === def) throw new PublishError(2, `--pages-branch must not be the default branch (${branch})`);
}

// ---------- report ----------

function nightDateOf(logPath: string): IsoDate {
  const dir = basename(dirname(logPath));
  if (DATE_RE.test(dir)) return parseDate(dir);
  const first = readFileSync(logPath, "utf8").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  try {
    const ts = (JSON.parse(first) as { ts?: unknown }).ts;
    const d = typeof ts === "string" ? ts.slice(0, 10) : "";
    if (DATE_RE.test(d)) return parseDate(d);
  } catch {
    // fall through to the error below
  }
  throw new PublishError(2, "cannot determine the night's date from the log path or its first event");
}

interface Generated {
  date: IsoDate;
  logName: string;
  srcDir: string;
  title: string | null;
  slackText: string;
}

function titleOf(html: string): string | null {
  const s = html.indexOf("<title>");
  const e = s < 0 ? -1 : html.indexOf("</title>", s);
  return e < 0 ? null : html.slice(s, e + "</title>".length);
}

function generateReport(deps: Deps, a: Args): Generated {
  const logPath = resolveInside(deps.cwd, a.log);
  if (!logPath.endsWith(".jsonl") || !existsSync(logPath) || !statSync(logPath).isFile()) throw new PublishError(2, "--log must be an existing .jsonl file");
  const logName = basename(logPath);
  if (!LOG_NAME_RE.test(logName)) throw new PublishError(2, "--log file name has unsupported characters");
  const date = nightDateOf(logPath);
  const reportUrl = `${a.pagesUrl}runs/${date}/`;
  const out = join("runs", date);
  const r = runReport({ log: a.log, out, reportUrl, cwd: deps.cwd, ...(a.repoUrl !== undefined ? { repoUrl: a.repoUrl } : {}) });
  if (!r.ok) throw new PublishError(1, r.error ?? "report generation failed");
  const srcDir = resolveInside(deps.cwd, out);
  return { date, logName, srcDir, title: titleOf(readFileSync(join(srcDir, "index.html"), "utf8")), slackText: readFileSync(join(srcDir, "slack.txt"), "utf8") };
}

// ---------- pages branch ----------

function rebuildRootIndex(tree: string): void {
  const runs = join(tree, "runs");
  const nights: { date: string; status: string; ready: number; held: number; href: string }[] = [];
  for (const d of existsSync(runs) ? readdirSync(runs, { withFileTypes: true }) : []) {
    const f = join(runs, d.name, "night.json");
    if (!d.isDirectory() || !existsSync(f)) continue;
    try {
      const n = JSON.parse(readFileSync(f, "utf8")) as NightJson;
      nights.push({ date: n.date ?? d.name, status: n.status, ready: n.tiles.prsReady, held: n.tiles.held, href: `runs/${d.name}/` });
    } catch {
      // an unreadable night.json is left out of the index
    }
  }
  writeFileSync(join(tree, "index.html"), renderIndex(nights));
  writeFileSync(join(tree, ".nojekyll"), "");
}

function copyNight(tree: string, g: Generated): void {
  const dest = resolveInside(tree, join("runs", g.date));
  mkdirSync(dest, { recursive: true });
  for (const name of ["index.html", "log.html", g.logName, "night.json"]) copyFileSync(join(g.srcDir, name), join(dest, name));
  rebuildRootIndex(tree);
}

async function commitAll(deps: Deps, tree: string, date: IsoDate): Promise<boolean> {
  await must(deps, gitArgs.addAll(), tree);
  const status = await must(deps, gitArgs.status(), tree);
  if (status.stdout.trim() === "") return false;
  await must(deps, gitArgs.commit(date), tree);
  return true;
}

async function fetchBranch(deps: Deps, branch: Branch): Promise<boolean> {
  const r = await deps.git(gitArgs.fetch(branch), deps.cwd);
  return r.code === 0;
}

/** Whether the pages branch exists on the remote; any git error stops the publish. */
async function branchExistsOnRemote(deps: Deps, branch: Branch): Promise<boolean> {
  const r = await deps.git(gitArgs.lsRemote(branch), deps.cwd);
  if (r.code !== 0) throw new PublishError(1, `git ls-remote failed (exit ${r.code}): ${scrub(r.stderr)}`);
  return r.stdout.trim() !== "";
}

/** A detached worktree at the pages branch, or an empty orphan one (returning its temporary branch name). */
async function addWorktree(deps: Deps, tree: string, branch: Branch, exists: boolean): Promise<string | undefined> {
  if (exists) {
    await must(deps, gitArgs.worktreeAdd(tree, remoteRef(branch)), deps.cwd);
    return undefined;
  }
  const tmpBranch = `sundown-pages-tmp-${deps.now()}`;
  await must(deps, gitArgs.worktreeAdd(tree, "HEAD"), deps.cwd);
  await must(deps, gitArgs.orphan(tmpBranch), tree);
  await must(deps, gitArgs.removeAll(), tree);
  return tmpBranch;
}

async function cleanupWorktree(deps: Deps, tree: string, tmpBranch: string | undefined): Promise<void> {
  await deps.git(gitArgs.worktreeRemove(tree), deps.cwd);
  rmSync(tree, { recursive: true, force: true });
  await deps.git(["worktree", "prune"], deps.cwd);
  if (tmpBranch !== undefined) await deps.git(gitArgs.deleteBranch(tmpBranch), deps.cwd);
}

function isRejection(r: GitResult): boolean {
  return /rejected|non-fast-forward|fetch first|failed to update ref/i.test(r.stderr);
}

async function pushWithRetry(deps: Deps, tree: string, g: Generated, branch: Branch): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const r = await deps.git(gitArgs.push(branch), tree);
    if (r.code === 0) return true;
    if (!isRejection(r) || attempt >= MAX_PUSH_RETRIES) throw new PublishError(1, `git push failed (exit ${r.code}): ${scrub(r.stderr)}`);
    deps.out(`push rejected, refetching and replaying (retry ${attempt + 1} of ${MAX_PUSH_RETRIES})`);
    if (await fetchBranch(deps, branch)) await must(deps, gitArgs.resetHard(branch), tree);
    copyNight(tree, g);
    await commitAll(deps, tree, g.date);
  }
}

/** Commit the night on the pages branch inside a temporary worktree; push unless dry-run. Returns whether it was pushed. */
export async function publishToPages(deps: Deps, a: Args, g: Generated): Promise<boolean> {
  const exists = await branchExistsOnRemote(deps, a.pagesBranch);
  if (exists && !(await fetchBranch(deps, a.pagesBranch))) throw new PublishError(1, `git fetch of ${REMOTE}/${a.pagesBranch} failed: nothing pushed`);
  const tree = mkdtempSync(join(deps.tmpRoot, "sundown-pages-"));
  let tmpBranch: string | undefined;
  try {
    tmpBranch = await addWorktree(deps, tree, a.pagesBranch, exists);
    copyNight(tree, g);
    if (!(await commitAll(deps, tree, g.date))) {
      deps.out(`nothing to publish: ${a.pagesBranch} already holds night ${g.date}`);
      return false;
    }
    if (a.dryRun) {
      deps.out(`dry-run: would push ${a.pagesBranch} with "Publish night ${g.date}" (runs/${g.date}/ and the root index); no push`);
      return false;
    }
    return await pushWithRetry(deps, tree, g, a.pagesBranch);
  } finally {
    await cleanupWorktree(deps, tree, tmpBranch);
  }
}

// ---------- wait ----------

async function isLive(deps: Deps, url: string, title: string | null): Promise<boolean> {
  try {
    const res = await deps.fetch(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(SLACK_TIMEOUT_MS) });
    if (res.status !== 200) return false;
    const body = await res.text();
    return title === null || body.includes(title);
  } catch {
    return false;
  }
}

export async function waitUntilLive(deps: Deps, url: string, title: string | null, waitSec: number, pollSec: number): Promise<void> {
  const deadline = deps.now() + waitSec * 1000;
  for (;;) {
    if (await isLive(deps, url, title)) return;
    if (deps.now() + pollSec * 1000 > deadline) throw new PublishError(3, `page not live after ${waitSec}s: ${url}`);
    deps.out(`page not live yet, polling again in ${pollSec}s`);
    await deps.sleep(pollSec * 1000);
  }
}

// ---------- slack ----------

/** The webhook url from the environment: undefined when unset or empty, exit 2 when it is not a Slack hooks url. */
export function webhookOf(env: Record<string, string | undefined>): string | undefined {
  const v = env.SLACK_WEBHOOK_URL;
  if (v === undefined || v.trim() === "") return undefined;
  const bad = new PublishError(2, `SLACK_WEBHOOK_URL must be an ${SLACK_PREFIX} url`);
  if (!v.startsWith(SLACK_PREFIX)) throw bad;
  try {
    if (new URL(v).hostname !== "hooks.slack.com") throw bad;
  } catch {
    throw bad;
  }
  return v;
}

async function postSlack(deps: Deps, webhook: string, text: string): Promise<void> {
  let status: number;
  try {
    const res = await deps.fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    status = res.status;
  } catch {
    throw new PublishError(4, "Slack post failed: network error or timeout");
  }
  if (status < 200 || status > 299) throw new PublishError(4, `Slack post failed: HTTP ${status}`);
}

// ---------- orchestration ----------

async function runSteps(argv: string[], deps: Deps, state: State): Promise<void> {
  const a = parsePublishArgs(argv);
  const webhook = webhookOf(deps.env);
  await guardBranch(deps, a.pagesBranch);
  const g = generateReport(deps, a);
  state.pageUrl = `${a.pagesUrl}runs/${g.date}/`;
  deps.out(`report generated in runs/${g.date}/`);
  state.published = await publishToPages(deps, a, g);
  if (a.dryRun) {
    deps.out(webhook === undefined ? "dry-run: Slack would be skipped: SLACK_WEBHOOK_URL not set" : "dry-run: would post the report to Slack; no post");
    return;
  }
  if (state.published) await waitUntilLive(deps, `${state.pageUrl}index.html`, g.title, a.waitSec, a.pollSec);
  if (webhook === undefined) {
    deps.out("Slack skipped: SLACK_WEBHOOK_URL not set");
    return;
  }
  state.slack = "failed";
  await postSlack(deps, webhook, g.slackText);
  state.slack = "posted";
}

export async function runPublish(argv: string[], deps: Deps): Promise<number> {
  const state: State = { published: false, pageUrl: "", slack: "skipped" };
  try {
    await runSteps(argv, deps, state);
    deps.out(JSON.stringify({ ok: true, published: state.published, pageUrl: state.pageUrl, slack: state.slack }));
    return 0;
  } catch (e) {
    const code = e instanceof PublishError ? e.code : 1;
    const error = e instanceof Error ? e.message : "unexpected error";
    deps.out(error);
    deps.out(JSON.stringify({ ok: false, published: state.published, pageUrl: state.pageUrl, slack: state.slack, error }));
    return code;
  }
}

async function main(): Promise<number> {
  const out = (line: string): void => console.log(line);
  try {
    let runner: GitRunner | undefined;
    // git is resolved on first use, after the arguments have been validated.
    const git: GitRunner = (args, cwd) => {
      runner ??= execGit(resolveGitExe(process.env));
      return runner(args, cwd);
    };
    return await runPublish(process.argv.slice(2), {
      git,
      fetch: globalThis.fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      env: process.env,
      cwd: resolve(process.cwd()),
      tmpRoot: tmpdir(),
      out,
    });
  } catch (e) {
    out(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return e instanceof PublishError ? e.code : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main());
}
