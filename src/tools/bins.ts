// Resolve `git` and `go` to absolute paths once at startup (avoids PATH lookups at every spawn).
import { statSync } from "node:fs";
import { delimiter, join } from "node:path";

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveBin(envValue: string | undefined, names: string[], fallback: string): string {
  if (envValue) return envValue;
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const full = join(dir, n);
      if (isFile(full)) return full;
    }
  }
  return fallback;
}

export const GIT_BIN: string = resolveBin(process.env.GIT_BIN, ["git", "git.exe"], "git");
export const GO_BIN: string = resolveBin(process.env.GO_BIN, ["go", "go.exe"], "go");
export const DOCKER_BIN: string = resolveBin(process.env.DOCKER_BIN, ["docker", "docker.exe"], "docker");

export const TASKKILL_BIN: string = join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "taskkill.exe");

/** Map a bare `git`/`go` command name to its resolved absolute path; other names pass through. */
export function resolveExecutable(name: string): string {
  if (name === "git") return GIT_BIN;
  if (name === "go") return GO_BIN;
  if (name === "docker") return DOCKER_BIN;
  return name;
}
