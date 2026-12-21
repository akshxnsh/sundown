// Scout: first-seen dates for flag names from git history (one `git log -p` pass).
import { execFileSync } from "node:child_process";
import { GIT_BIN } from "../tools/bins.ts";
import { resolveInside } from "../validate.ts";

type RunGit = (args: string[], cwd: string, timeoutMs: number) => string;

const defaultRunGit: RunGit = (args, cwd, timeoutMs) =>
  execFileSync(GIT_BIN, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });

/** Map name -> author date of the oldest non-merge commit whose diff adds that identifier. Empty on any failure. */
export function gitFirstSeen(
  repoDir: string,
  names: Iterable<string>,
  pathspecs: string[],
  opts: { timeoutMs?: number; runGit?: RunGit } = {},
): Map<string, Date> {
  const found = new Map<string, Date>();
  try {
    const wanted = new Set(names);
    if (wanted.size === 0) return found;
    for (const p of pathspecs) {
      if (typeof p !== "string" || p.startsWith("-") || p.split(/[\\/]/).includes("..")) throw new Error("invalid pathspec");
      resolveInside(repoDir, p);
    }
    const run = opts.runGit ?? defaultRunGit;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    if (run(["rev-parse", "--is-shallow-repository"], repoDir, timeoutMs).trim() === "true") return found;
    const out = run(
      ["log", "--reverse", "--no-merges", "--format=%x01%aI", "-p", "-U0", "--", ...pathspecs],
      repoDir,
      timeoutMs,
    );
    let date: Date | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("\x01")) {
        const d = new Date(line.slice(1).trim());
        date = Number.isNaN(d.getTime()) ? null : d;
        continue;
      }
      if (!date || !line.startsWith("+") || line.startsWith("+++")) continue;
      for (const id of line.match(/[A-Za-z0-9_]+/g) ?? []) {
        if (wanted.has(id) && !found.has(id)) found.set(id, date);
      }
    }
    return found;
  } catch {
    return new Map<string, Date>();
  }
}
