// Archives a night's run log into the repo: copies the run files into runs/official-<date>/ in a temporary detached
// worktree of origin/main, commits there, and pushes to the branch official/<runId> only. Never touches the user's checkout.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { GIT_BIN } from "../src/tools/bins.ts";

const RUN_ID = /^[\w.-]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BRANCH = /^official\/[\w.-]+$/;
const IDENT = ["-c", "user.name=Sundown", "-c", "user.email=noreply@users.noreply.github.com"];

/** Default git: execFile of the repo's git binary with an argument array; resolves { code, stdout, stderr }, never rejects. */
export function defaultGit(args, cwd) {
  return new Promise((done) => {
    execFile(GIT_BIN, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
      done({ code, stdout: stdout ?? "", stderr: err && typeof err.code !== "number" ? `${stderr ?? ""}${err.message}` : (stderr ?? "") });
    });
  });
}

/** Run git and throw when it fails. */
async function must(git, args, cwd) {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (${r.code}): ${String(r.stderr ?? "").trim().slice(0, 300)}`);
}

/** Copy every existing file into <dir>. */
function copyFiles(files, dir) {
  mkdirSync(dir, { recursive: true });
  for (const f of files) if (existsSync(f)) copyFileSync(f, join(dir, basename(f)));
}

/** Commit and push the archive from inside a prepared worktree. */
async function commitAndPush(git, wt, { runId, date, files, branch }) {
  copyFiles(files, join(wt, "runs", `official-${date}`));
  await must(git, ["add", "--", `runs/official-${date}`], wt);
  await must(git, [...IDENT, "commit", "-m", `Official night ${date}: run log (${runId})`], wt);
  await must(git, ["push", "origin", `HEAD:refs/heads/${branch}`], wt);
}

/**
 * Archive one night. Returns { ok: true, branch } or { ok: false, reason }; never throws.
 * `git` is injectable: (args, cwd) => Promise<{ code, stdout, stderr }>.
 */
export async function archiveNight({ cwd, runId, date, files, git = defaultGit } = {}) {
  if (typeof runId !== "string" || !RUN_ID.test(runId) || /^\.+$/.test(runId)) return { ok: false, reason: "invalid runId" };
  if (typeof date !== "string" || !DATE.test(date)) return { ok: false, reason: "invalid date" };
  const branch = `official/${runId}`;
  if (!BRANCH.test(branch) || branch === "main" || branch === "master") return { ok: false, reason: "refusing branch" };
  let tmp;
  let wt;
  try {
    tmp = mkdtempSync(join(tmpdir(), "sundown-archive-"));
    wt = join(tmp, "wt");
    await must(git, ["fetch", "origin", "main"], cwd);
    await must(git, ["worktree", "add", "--detach", "--", wt, "origin/main"], cwd);
    await commitAndPush(git, wt, { runId, date, files: files ?? [], branch });
    return { ok: true, branch };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    try { if (wt) await git(["worktree", "remove", "--force", "--", wt], cwd); } catch { /* best effort */ }
    try { await git(["worktree", "prune"], cwd); } catch { /* best effort */ }
    try { if (tmp) rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
