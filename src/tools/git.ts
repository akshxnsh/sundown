// Small read-only git helpers for court's memo (tree sha, dirty check).
import { execFile } from "node:child_process";
import { GIT_BIN } from "./bins.ts";

export type GitRun = (args: string[]) => Promise<{ code: number | null; out: string }>;

export const defaultGitRun = (repoDir: string): GitRun => (args) =>
  new Promise((resolve) => {
    execFile(GIT_BIN, ["-C", repoDir, ...args], { encoding: "utf8", windowsHide: true, timeout: 60_000 }, (err, stdout) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, out: String(stdout ?? "") });
    });
  });

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Tree sha of HEAD, or undefined when it cannot be read or is not a sha. */
export async function headTreeSha(run: GitRun): Promise<string | undefined> {
  const r = await run(["rev-parse", "HEAD^{tree}"]);
  const sha = r.out.trim();
  return r.code === 0 && SHA_RE.test(sha) ? sha : undefined;
}

/** True when the working tree has uncommitted changes; unknown counts as dirty. */
export async function isDirty(run: GitRun): Promise<boolean> {
  const r = await run(["status", "--porcelain"]);
  return r.code !== 0 || r.out.trim() !== "";
}
