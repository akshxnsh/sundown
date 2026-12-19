// GitHub access through the `gh` CLI via an injectable command runner.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeBranch } from "../validate.ts";

export interface CommandResult { code: number | null; stdout: string; stderr: string }
export type CommandRunner = (cmd: string[]) => Promise<CommandResult>;

/** Default runner: spawns the command (normally `gh`) without a shell. */
export const defaultCommandRunner: CommandRunner = (cmd) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(cmd[0]!, cmd.slice(1), { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    child.on("error", (e) => resolve({ code: -1, stdout, stderr: stderr + e.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

export interface PullRequestRef { number: number; url: string; created: boolean }
export interface PrCheck { name: string; state: string }
export interface PrStatus { mergeable: string; mergeStateStatus: string }

export function createGithub(run: CommandRunner = defaultCommandRunner, opts?: { allowedRepos: string[]; baseBranch?: string }) {
  const baseBranch = opts?.baseBranch ?? "main";
  const allowed = new Set(opts?.allowedRepos ?? []);

  async function gh(args: string[]): Promise<string> {
    const r = await run(["gh", ...args]);
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
    return r.stdout;
  }

  return {
    /** Idempotent: reuse an open PR for `head`, else create one. Never targets anything but main on an allowlisted repo. */
    async openPullRequest(o: { repo: string; base: string; head: string; title: string; body: string }): Promise<PullRequestRef> {
      if (o.base !== baseBranch) throw new Error(`refusing to open PR: base must be "${baseBranch}", got "${o.base}"`);
      if (!allowed.has(o.repo)) throw new Error(`refusing to open PR: repo "${o.repo}" is not in the allowlist`);

      const listed = JSON.parse(
        (await gh(["pr", "list", "--repo", o.repo, "--head", o.head, "--state", "open", "--json", "number,url"])) || "[]",
      ) as { number: number; url: string }[];
      if (listed.length) return { number: listed[0]!.number, url: listed[0]!.url, created: false };

      // Body goes through a temp file to avoid command-line quoting problems.
      const dir = mkdtempSync(join(tmpdir(), "sundown-pr-"));
      try {
        const bodyFile = join(dir, "body.md");
        writeFileSync(bodyFile, o.body);
        const out = await gh([
          "pr", "create", "--repo", o.repo, "--base", o.base, "--head", o.head,
          "--title", o.title, "--body-file", bodyFile,
        ]);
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
    async pushBranch(o: { repoDir: string; repo: string; branch: string }): Promise<void> {
      if (!allowed.has(o.repo)) throw new Error(`refusing to push: repo "${o.repo}" is not in the allowlist`);
      safeBranch(o.branch);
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
