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
    const follow = pathspecs.length === 1 && !/[*?[]/.test(pathspecs[0]!) ? ["--follow"] : [];
    const out = run(
      ["log", ...(follow.length ? [] : ["--reverse"]), "--no-merges", "--format=%x01%aI", "-p", "-U0", ...follow, "--", ...pathspecs],
      repoDir,
      timeoutMs,
    );
    let date: Date | null = null;
    let commitIdx = -1;
    const rootNames: string[] = [];
    // `--follow` misbehaves with `--reverse`, so reverse the commit order ourselves.
    let lines = out.split("\n");
    if (follow.length) {
      const chunks = out.split("\x01").slice(1).reverse();
      lines = chunks.flatMap((c) => ("\x01" + c).split("\n"));
    }
    for (const line of lines) {
      if (line.startsWith("\x01")) {
        const d = new Date(line.slice(1).trim());
        date = Number.isNaN(d.getTime()) ? null : d;
        commitIdx++;
        continue;
      }
      if (!date || !line.startsWith("+") || line.startsWith("+++")) continue;
      for (const id of line.match(/[A-Za-z0-9_]+/g) ?? []) {
        if (wanted.has(id) && !found.has(id)) {
          found.set(id, date);
          if (commitIdx === 0) rootNames.push(id);
        }
      }
    }
    const deadline = Date.now() + timeoutMs;
    for (const name of rootNames.slice(0, 50)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const res = run(["log", "--reverse", "--no-merges", "--format=%aI", `-S${name}`, "--", "."], repoDir, remaining);
        for (const l of res.split("\n")) {
          const t = l.trim();
          if (!t) continue;
          const d = new Date(t);
          if (Number.isNaN(d.getTime())) continue;
          const cur = found.get(name);
          if (cur && d.getTime() < cur.getTime()) found.set(name, d);
          break;
        }
      } catch {
        // keep path-based date
      }
    }
    return found;
  } catch {
    return new Map<string, Date>();
  }
}
