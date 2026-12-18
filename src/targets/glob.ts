// Minimal glob matching for repo-relative paths: `**`, `*` and `?` only.
import type { TargetAdapter } from "./adapter.ts";

const toPosix = (p: string) => p.replace(/\\/g, "/");

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?"; // zero or more directories
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesGlob(path: string, globs: readonly string[]): boolean {
  const p = toPosix(path);
  return globs.some((g) => globToRegExp(g).test(p));
}

/** True when the adapter's rule or its configured generatedPaths say the file is generated. */
export function isGeneratedPath(adapter: TargetAdapter, path: string, extraGlobs: readonly string[] = []): boolean {
  return adapter.isGeneratedFile(path) || matchesGlob(path, [...(adapter.generatedPaths ?? []), ...extraGlobs]);
}
