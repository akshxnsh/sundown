// GitHub access through the `gh` CLI via an injectable command runner.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stepSignal, throwIfStopped } from "../crew/stepAbort.ts";
import { safeBranch, safeBranchPrefix } from "../validate.ts";

export interface CommandResult { code: number | null; stdout: string; stderr: string }
export type CommandRunner = (cmd: string[]) => Promise<CommandResult>;

const COMMAND_TIMEOUT_MS = 120_000;
const RETRY_WAITS_SEC = [10, 20, 40, 80];
// "timeout" and "EOF" must stand alone, so a branch or flag name containing them does not count.
const TRANSIENT = /could not resolve host|connection (?:was )?(?:reset|refused|timed out)|timed out|(?<![\w-])(?:timeout|EOF)(?![\w-])|TLS handshake|(?:HTTP|returned error:) ?50[234]\b|rate limit|network (?:is )?unreachable|dial tcp|error connecting/i;

/** Default runner: spawns the command (normally `gh`) without a shell; kills it after 120 s. */
export const defaultCommandRunner: CommandRunner = (cmd) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd[0]!, cmd.slice(1), { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const done = (r: CommandResult) => {
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill();
      // A grandchild (e.g. a git remote helper) can keep the pipes open, so do not wait for "close".
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code: -1, stdout, stderr: `${stderr}\ncommand timeout: killed after ${COMMAND_TIMEOUT_MS / 1000} s` });
    }, COMMAND_TIMEOUT_MS);
    child.on("error", (e) => done({ code: -1, stdout, stderr: stderr + e.message }));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });

export interface PullRequestRef { number: number; url: string; created: boolean }
export interface PrCheck { name: string; state: string }
export interface PrStatus { mergeable: string; mergeStateStatus: string }

const SUNDOWN_LABELS = [
  { name: "sundown", color: "fbca04", description: "Opened by Sundown" },
  { name: "needs-human-review", color: "d93f0b", description: "A person must review this before merge" },
  { name: "sundown-held", color: "ededed", description: "Sundown held this flag; see the PR comment" },
];

export function createGithub(runOnce: CommandRunner = defaultCommandRunner, opts?: { allowedRepos: string[]; baseBranch?: string; warn?: (message: string) => void; sleep?: (ms: number) => Promise<void> }) {
  const sleep: (ms: number, signal?: AbortSignal) => Promise<void> = opts?.sleep ?? ((ms, signal) => delay(ms, undefined, signal ? { signal } : {}));

  /** Waits before a retry; throws at once when the running step is stopped. */
  async function retryWait(ms: number): Promise<void> {
    throwIfStopped();
    const signal = stepSignal();
    if (!signal) return sleep(ms);
    let onAbort = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // The default sleep rejects on abort (and drops its timer); throwIfStopped below reports the stop.
      await Promise.race([aborted, sleep(ms, signal).catch((e) => { if (!signal.aborted) throw e; })]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    throwIfStopped();
  }

  /** Runs a command, retrying transient network/GitHub errors; `retried` says whether it ran more than once. Starts nothing once the step is stopped. */
  async function run(cmd: string[]): Promise<CommandResult & { retried: boolean }> {
    throwIfStopped();
    let r = await runOnce(cmd);
    let retries = 0;
    while (r.code !== 0 && TRANSIENT.test(r.stderr) && retries < RETRY_WAITS_SEC.length) {
      await retryWait(RETRY_WAITS_SEC[retries++]! * 1000);
      r = await runOnce(cmd);
    }
    return { ...r, retried: retries > 0 };
  }
  const baseBranch = opts?.baseBranch ?? "main";
  const allowed = new Set(opts?.allowedRepos ?? []);

  async function gh(args: string[]): Promise<string> {
    const r = await run(["gh", ...args]);
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
    return r.stdout;
  }

  function requireAllowed(repo: string, what: string): void {
    if (!allowed.has(repo)) throw new Error(`refusing to ${what}: repo "${repo}" is not in the allowlist`);
  }

  function requireNumber(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new Error(`invalid PR number ${String(n)}`);
  }

  /** Runs `gh <args-before> --body-file <tmp>` with the body written to a temp file. */
  async function withBodyFile(body: string, build: (bodyFile: string) => string[]): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "sundown-pr-"));
    try {
      const bodyFile = join(dir, "body.md");
      writeFileSync(bodyFile, body);
      await gh(build(bodyFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    /** Head refs (`<prefix>*` only, default `sundown/`) of open PRs on a repo. Read-only; throws when gh fails. */
    async listOpenSundownBranches(repo: string, branchPrefix: string = "sundown/"): Promise<string[]> {
      const prefix = safeBranchPrefix(branchPrefix);
      const out = await gh(["pr", "list", "--repo", repo, "--state", "open", "--json", "headRefName", "--limit", "200"]);
      const parsed = JSON.parse(out || "[]") as { headRefName?: unknown }[];
      if (!Array.isArray(parsed)) throw new Error("gh pr list returned unexpected JSON");
      return parsed
        .map((p) => p?.headRefName)
        .filter((h): h is string => typeof h === "string" && h.startsWith(prefix));
    },

    /** Replaces the body of an existing PR on an allowlisted repo. */
    async updatePullRequestBody(o: { repo: string; number: number; body: string }): Promise<void> {
      requireAllowed(o.repo, "edit PR");
      requireNumber(o.number);
      await withBodyFile(o.body, (f) => ["pr", "edit", String(o.number), "--repo", o.repo, "--body-file", f]);
    },

    /** Adds a comment to a PR on an allowlisted repo. */
    async commentOnPullRequest(o: { repo: string; number: number; body: string }): Promise<void> {
      requireAllowed(o.repo, "comment on PR");
      requireNumber(o.number);
      await withBodyFile(o.body, (f) => ["pr", "comment", String(o.number), "--repo", o.repo, "--body-file", f]);
    },

    /** Marks a draft PR ready for review; an already-ready PR counts as success. */
    async markReady(o: { repo: string; number: number }): Promise<void> {
      requireAllowed(o.repo, "mark PR ready");
      requireNumber(o.number);
      const r = await run(["gh", "pr", "ready", String(o.number), "--repo", o.repo]);
      if (r.code === 0 || /already/i.test(r.stderr + r.stdout)) return;
      throw new Error(`gh pr ready failed (${r.code}): ${r.stderr.trim()}`);
    },

    /** Closes a PR with a comment (the branch is kept). There is deliberately no merge method. */
    async closePullRequest(o: { repo: string; number: number; comment: string }): Promise<void> {
      requireAllowed(o.repo, "close PR");
      requireNumber(o.number);
      await gh(["pr", "close", String(o.number), "--repo", o.repo, "--comment", o.comment]);
    },

    /** Adds existing labels; a label that does not exist is skipped with a warning (labels are never created). */
    async addLabels(o: { repo: string; number: number; labels: string[] }): Promise<void> {
      requireAllowed(o.repo, "label PR");
      requireNumber(o.number);
      for (const label of o.labels) {
        if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,49}$/.test(label)) throw new Error(`invalid label ${JSON.stringify(label)}`);
        const r = await run(["gh", "pr", "edit", String(o.number), "--repo", o.repo, "--add-label", label]);
        if (r.code === 0) continue;
        if (/not found|could not add label/i.test(r.stderr)) {
          opts?.warn?.(`label "${label}" does not exist on ${o.repo}; skipped`);
          continue;
        }
        throw new Error(`gh pr edit failed (${r.code}): ${r.stderr.trim()}`);
      }
    },

    /** Creates only the missing Sundown labels (never edits or deletes). Failures are reported, not thrown, except a non-allowlisted repo. */
    async ensureLabels(o: { repo: string }): Promise<{ created: string[]; failed: { name: string; error: string }[] }> {
      requireAllowed(o.repo, "create labels");
      const created: string[] = [];
      const failed: { name: string; error: string }[] = [];
      let existing: Set<string>;
      try {
        const out = await gh(["label", "list", "--repo", o.repo, "--json", "name", "--limit", "200"]);
        const parsed = JSON.parse(out || "[]") as { name?: unknown }[];
        if (!Array.isArray(parsed)) throw new Error("unexpected JSON");
        existing = new Set(parsed.map((l) => l?.name).filter((n): n is string => typeof n === "string"));
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { created, failed: SUNDOWN_LABELS.map((l) => ({ name: l.name, error })) };
      }
      for (const l of SUNDOWN_LABELS) {
        if (existing.has(l.name)) continue;
        try {
          await gh(["label", "create", l.name, "--repo", o.repo, "--color", l.color, "--description", l.description]);
          created.push(l.name);
        } catch (e) {
          failed.push({ name: l.name, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return { created, failed };
    },

    /** Idempotent: reuse an open PR for `head`, else create one. Never targets anything but main on an allowlisted repo. */
    async openPullRequest(o: { repo: string; base: string; head: string; title: string; body: string; draft?: boolean }): Promise<PullRequestRef> {
      if (o.base !== baseBranch) throw new Error(`refusing to open PR: base must be "${baseBranch}", got "${o.base}"`);
      if (!allowed.has(o.repo)) throw new Error(`refusing to open PR: repo "${o.repo}" is not in the allowlist`);

      const findOpen = async (): Promise<PullRequestRef | undefined> => {
        const listed = JSON.parse(
          (await gh(["pr", "list", "--repo", o.repo, "--head", o.head, "--state", "open", "--json", "number,url"])) || "[]",
        ) as { number: number; url: string }[];
        return listed.length ? { number: listed[0]!.number, url: listed[0]!.url, created: false } : undefined;
      };
      const existing = await findOpen();
      if (existing) return existing;

      // Body goes through a temp file to avoid command-line quoting problems.
      const dir = mkdtempSync(join(tmpdir(), "sundown-pr-"));
      try {
        const bodyFile = join(dir, "body.md");
        writeFileSync(bodyFile, o.body);
        const r = await run([
          "gh", "pr", "create", "--repo", o.repo, "--base", o.base, "--head", o.head,
          "--title", o.title, "--body-file", bodyFile,
          // Draft only for a newly created PR; a reused PR keeps its state.
          ...(o.draft ? ["--draft"] : []),
        ]);
        if (r.code !== 0) {
          // An earlier attempt can create the PR and lose the response.
          if (r.retried && /already exists/i.test(r.stderr)) {
            const made = await findOpen();
            if (made) return made;
          }
          throw new Error(`gh pr create failed (${r.code}): ${r.stderr.trim()}`);
        }
        const out = r.stdout;
        const url = out.trim().split(/\s+/).pop() ?? "";
        const m = /\/pull\/(\d+)/.exec(url);
        if (!m) throw new Error(`could not parse PR url from gh output: ${out.trim()}`);
        return { number: Number(m[1]), url, created: true };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async getPrChecks(repo: string, number: number): Promise<PrCheck[]> {
      const args = ["pr", "checks", String(number), "--repo", repo, "--json", "name,state"];
      const r = await run(["gh", ...args]);
      // gh exits 0 (pass), 1 (fail) or 8 (pending); accept those when stdout is JSON.
      if ((r.code === 0 || r.code === 1 || r.code === 8) && (r.code === 0 || r.stdout.trim())) {
        try {
          const parsed = JSON.parse(r.stdout || "[]") as unknown;
          if (Array.isArray(parsed)) return parsed as PrCheck[];
        } catch { /* fall through to error */ }
      }
      throw new Error(`gh pr checks failed (${r.code}): ${r.stderr.trim()}`);
    },

    /** Push a sundown/* branch to origin, only if origin is the allowlisted repo. */
    async pushBranch(o: { repoDir: string; repo: string; branch: string; branchPrefix?: string }): Promise<void> {
      if (!allowed.has(o.repo)) throw new Error(`refusing to push: repo "${o.repo}" is not in the allowlist`);
      safeBranch(o.branch, o.branchPrefix);
      const r = await run(["git", "-C", o.repoDir, "remote", "get-url", "origin"]);
      if (r.code !== 0) throw new Error(`could not read origin url: ${r.stderr.trim()}`);
      const url = r.stdout.trim();
      const okUrls = [`https://github.com/${o.repo}`, `https://github.com/${o.repo}.git`, `git@github.com:${o.repo}`, `git@github.com:${o.repo}.git`];
      if (!okUrls.includes(url)) throw new Error(`refusing to push: origin "${url}" does not match allowlisted repo "${o.repo}"`);
      // The remote branch may exist from an earlier run; learn its sha so the lease is not "stale info".
      let remoteSha = "";
      const fetched = await run(["git", "-C", o.repoDir, "fetch", "origin", o.branch]);
      if (fetched.code === 0) {
        const rev = await run(["git", "-C", o.repoDir, "rev-parse", "FETCH_HEAD"]);
        if (rev.code === 0 && /^[0-9a-f]{40,64}$/i.test(rev.stdout.trim())) remoteSha = rev.stdout.trim();
      }
      const p = remoteSha
        ? await run(["git", "-C", o.repoDir, "push", `--force-with-lease=${o.branch}:${remoteSha}`, "origin", o.branch])
        : await run(["git", "-C", o.repoDir, "push", "-u", "origin", o.branch]);
      if (p.code !== 0) throw new Error(`git push failed (${p.code}): ${p.stderr.trim()}`);
    },

    async getPrStatus(repo: string, number: number): Promise<PrStatus> {
      const out = await gh(["pr", "view", String(number), "--repo", repo, "--json", "mergeStateStatus,mergeable"]);
      const j = JSON.parse(out) as PrStatus;
      return { mergeable: j.mergeable, mergeStateStatus: j.mergeStateStatus };
    },
  };
}
