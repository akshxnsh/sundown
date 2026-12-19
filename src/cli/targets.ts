// `node src/cli/targets.ts check [--targets-file path]`: static checks of sundown.targets.yml.
import { parseArgs } from "node:util";
import { existsSync, globSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveExecutable } from "../tools/bins.ts";
import { adapterNames, getAdapter } from "../targets/index.ts";
import { loadTargets } from "../targets/config.ts";
import type { Targets } from "../targets/config.ts";

export const DEFAULT_TARGETS_FILE = "sundown.targets.yml";

export type CheckStatus = "ok" | "WARN" | "FAIL";

export interface TargetCheck {
  target: string;
  status: CheckStatus;
  /** One line per finding, prefixed with its own level. */
  messages: { level: "WARN" | "FAIL"; text: string }[];
}

export interface CheckDeps {
  targets: Targets;
  /** Directory localDir is resolved against. */
  baseDir: string;
  isDir(path: string): boolean;
  /** True when at least one file under `dir` matches `glob`. */
  globMatches(dir: string, glob: string): boolean;
  /** True when the command word resolves to an executable. */
  binResolves(name: string): boolean;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function defaultBinResolves(name: string): boolean {
  const mapped = resolveExecutable(name);
  if (isAbsolute(mapped) || mapped.includes("/") || mapped.includes("\\")) return isFile(mapped);
  const exts = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    if (exts.some((e) => isFile(join(dir, mapped + e)))) return true;
  }
  // `git`/`go`/`docker` resolve to a bare fallback when not found on PATH.
  return false;
}

export function defaultDeps(targets: Targets, baseDir: string = process.cwd()): CheckDeps {
  return {
    targets,
    baseDir,
    isDir: (p) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    globMatches: (dir, glob) => {
      if (!/[*?[{]/.test(glob)) return existsSync(join(dir, glob));
      return globSync(glob, { cwd: dir }).length > 0;
    },
    binResolves: defaultBinResolves,
  };
}

function badGeneratedPath(p: string): boolean {
  if (p === "" || isAbsolute(p) || p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return true;
  return p.split(/[\\/]/).includes("..");
}

/** Checks every target; never throws for a bad target, it reports FAIL instead. */
export function checkTargets(deps: CheckDeps): TargetCheck[] {
  const out: TargetCheck[] = [];
  for (const [name, t] of Object.entries(deps.targets)) {
    const messages: TargetCheck["messages"] = [];
    const fail = (text: string) => messages.push({ level: "FAIL", text });
    const warn = (text: string) => messages.push({ level: "WARN", text });

    let adapterOk = adapterNames().includes(t.adapter);
    if (!adapterOk) fail(`unknown adapter "${t.adapter}"; known: ${adapterNames().join(", ")}`);

    const dir = resolve(deps.baseDir, t.localDir);
    if (!deps.isDir(dir)) {
      warn(`missing clone at ${t.localDir}`);
    } else {
      for (const g of t.flagDiscovery.globs) {
        let hit = false;
        try {
          hit = deps.globMatches(dir, g);
        } catch {
          hit = false;
        }
        if (!hit) fail(`flagDiscovery glob matches no file: ${g}`);
      }
    }

    // Commands run in the container when one is configured, so a host-side miss is only a warning there.
    const missing = t.container ? warn : fail;
    const cmds: [string, string | undefined][] = [["build", t.build?.[0]], ["regenerate", t.regenerate[0]]];
    if (adapterOk && !t.build?.length) {
      try {
        cmds[0] = ["build", getAdapter(t.adapter).buildCommand()[0]];
      } catch {
        adapterOk = false;
      }
    }
    for (const [what, bin] of cmds) {
      if (bin && !deps.binResolves(bin)) missing(`${what} binary not found: ${bin}`);
    }

    for (const p of t.generatedPaths) {
      if (badGeneratedPath(p)) fail(`generatedPaths entry must be relative without "..": ${JSON.stringify(p)}`);
    }

    const status: CheckStatus = messages.some((m) => m.level === "FAIL") ? "FAIL" : messages.length ? "WARN" : "ok";
    out.push({ target: name, status, messages });
  }
  return out;
}

export function formatChecks(results: TargetCheck[]): string[] {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.status} ${r.target}`);
    for (const m of r.messages) lines.push(`  ${m.level}: ${m.text}`);
  }
  return lines;
}

export function exitCodeFor(results: TargetCheck[]): number {
  return results.some((r) => r.status === "FAIL") ? 1 : 0;
}

export function main(argv: string[]): number {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { "targets-file": { type: "string", default: DEFAULT_TARGETS_FILE } },
  });
  if (positionals[0] !== "check" || positionals.length !== 1) {
    console.error("usage: node src/cli/targets.ts check [--targets-file path]");
    return 2;
  }
  const targets = loadTargets(values["targets-file"]!);
  const results = checkTargets(defaultDeps(targets));
  for (const l of formatChecks(results)) console.log(l);
  return exitCodeFor(results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
