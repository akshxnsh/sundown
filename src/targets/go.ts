// Go target adapter.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { shQuote } from "../tools/godocker.ts";
import { safePackagePath } from "../validate.ts";
import { trimEndChars, trimStartChars } from "../text.ts";
import type { ModuleRun, TargetAdapter } from "./adapter.ts";

const toPosix = (p: string) => p.replace(/\\/g, "/");
const eachLine = (output: string) => output.replace(/\r\n/g, "\n").split("\n");

export interface GoAdapterOpts {
  containerImage?: string;
  regenerateCommand?: string[] | null;
  /** Repo-relative Go module dir; commands run there and units are relative to it. */
  workDir?: string;
  /** Run in workDir before each command: a shell string or one argv list. */
  setup?: string | string[];
  /** Build command words (relative to workDir); default `go build ./...`. */
  build?: string[];
}

/**
 * One `sh -c` script: `cd <workDir> && <setup> && <cmd>`, every argument quoted.
 * A failing setup is ignored when go.work exists (e.g. `go work init` run twice).
 */
export function wrapCommand(workDir: string, setup: string | string[] | undefined, cmd: string[]): string[] {
  const parts: string[] = [];
  if (workDir) parts.push(`cd ${shQuote(workDir)}`);
  const s = Array.isArray(setup) ? setup.map(shQuote).join(" ") : setup;
  if (s) parts.push(`{ ( ${s} ) || [ -f go.work ]; }`);
  parts.push(cmd.map(shQuote).join(" "));
  return ["sh", "-c", parts.join(" && ")];
}

/** Drop a leading `./` or `/` run and any trailing slashes. */
function normalizeWorkDir(v: string): string {
  const start = v.startsWith(".") ? 1 : 0;
  const head = v[start] === "/" ? trimStartChars(v.slice(start), "/") : v;
  return trimEndChars(head, "/");
}

/** "./a/b" -> "a/b", "." -> "". */
const dirOf = (unit: string): string => (unit === "." ? "" : unit.replace(/^\.\//, ""));

/** Directory of the nearest go.mod at or above `dir`; undefined when there is none. */
function moduleDir(root: string, dir: string): string | undefined {
  for (let d = dir; ; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "") {
    if (existsSync(join(root, d, "go.mod"))) return d;
    if (!d) return undefined;
  }
}

/** Module directories listed by the `use` lines of the root go.work. */
function workModules(root: string): Set<string> {
  const file = join(root, "go.work");
  if (!existsSync(file)) return new Set();
  const text = eachLine(readFileSync(file, "utf8")).map((l) => l.split("//")[0]!.trim());
  const out = new Set<string>();
  let inBlock = false;
  for (const line of text) {
    let entry: string | undefined;
    if (inBlock) {
      if (line === ")") inBlock = false;
      else entry = line;
    } else if (/^use\s*\($/.test(line)) inBlock = true;
    else if (/^use\s/.test(line)) entry = line.slice(3).trim();
    if (!entry) continue;
    const dir = trimEndChars(posix.normalize(entry.replace(/^["`]|["`]$/g, "")), "/");
    out.add(dir === "." ? "" : dir);
  }
  return out;
}

/** Root-module and go.work units run from the root as they are; other modules run from their own directory. */
function goModuleRuns(repoDir: string, units: string[]): ModuleRun[] {
  const listed = workModules(repoDir);
  const groups = new Map<string, string[]>();
  for (const unit of units) {
    const path = dirOf(unit);
    const found = moduleDir(repoDir, path) ?? "";
    const dir = listed.has(found) ? "" : found;
    let rel = unit;
    if (dir) rel = path === dir ? "." : `./${path.slice(dir.length + 1)}`;
    (groups.get(dir) ?? groups.set(dir, []).get(dir)!).push(rel);
  }
  return [...groups].map(([dir, rel]) => ({
    dir,
    units: rel,
    wrap: (cmd) => (dir ? wrapCommand(dir, undefined, ["env", "GOWORK=off", ...cmd]) : cmd),
  }));
}

/** `units` (relative to `root`) whose package `go test` reports as "[no test files]". */
function goUntested(root: string, units: string[], output: string): string[] {
  const bare = new Set<string>();
  for (const line of eachLine(output)) {
    const m = /^\?\s+(\S+)\s+\[no test files\]/.exec(line);
    if (m) bare.add(m[1]!);
  }
  if (!bare.size) return [];
  return units.filter((unit) => {
    const path = dirOf(unit);
    const dir = moduleDir(root, path);
    if (dir === undefined) return false;
    const name = /^module\s+"?([^\s"]+)/m.exec(readFileSync(join(root, dir, "go.mod"), "utf8"))?.[1];
    return !!name && bare.has(posix.join(name, path.slice(dir.length)));
  });
}

export function createGoAdapter(o: GoAdapterOpts = {}): TargetAdapter {
  const regen = o.regenerateCommand ?? null;
  const workDir = normalizeWorkDir(o.workDir ?? "");
  const wrap = (cmd: string[]): string[] => (workDir || o.setup ? wrapCommand(workDir, o.setup, cmd) : cmd);
  return {
    name: "go",
    testFileHint: "`_test.go` file or testdata",
    buildCoversTests: false,
    get containerImage() {
      return process.env.SUNDOWN_GO_DOCKER || o.containerImage;
    },
    containerOpts: {
      env: { GITALY_TESTING_GIT_BINARY: "/usr/bin/git" },
      volumes: ["sundown-gomod-v2:/cache/go-mod", "sundown-gocache-v2:/cache/go-build"],
    },
    isTestFile(path) {
      const p = toPosix(path);
      return p.endsWith("_test.go") || p.startsWith("testdata/") || p.includes("/testdata/");
    },
    isGeneratedFile(path) {
      return toPosix(path).endsWith(".pb.go");
    },
    isBuildArtifact(path) {
      const name = toPosix(path).split("/").pop()!;
      return /\.(exe|test|out)$/.test(name);
    },
    buildCommand: () => wrap(o.build?.length ? [...o.build] : ["go", "build", "./..."]),
    testCommand({ units, names, verbose }) {
      if (names?.length) return wrap(["go", "test", ...units, "-v", "-count=1", "-run", `^(${names.join("|")})$`]);
      if (verbose) return wrap(["go", "test", ...units, "-v", "-count=1"]);
      return wrap(["go", "test", ...units]);
    },
    parseTestResults(output) {
      const out = new Set<string>();
      for (const raw of eachLine(output)) {
        const m = /^--- PASS: (\S+)/.exec(raw); // subtests are indented and ignored
        if (m) out.add(m[1]!);
      }
      return [...out];
    },
    parseTestFailures(output) {
      const out: string[] = [];
      for (const raw of eachLine(output)) {
        const m = /^\s*--- FAIL: (\S+)/.exec(raw);
        if (m) out.push(m[1]!);
      }
      return out;
    },
    noTestsRan: (output) => /no tests to run/.test(output),
    assertionPattern: /\b(t\.(Error|Errorf|Fatal|Fatalf|Fail)|assert\.|require\.)/,
    testDeclPattern: /^func Test\w*\(/,
    validateUnit: safePackagePath,
    unitsFor(changed) {
      const set = new Set<string>();
      for (const f of changed) {
        let p = toPosix(f);
        if (workDir) {
          if (!p.startsWith(`${workDir}/`)) continue; // outside the module
          p = p.slice(workDir.length + 1);
        }
        if (!p.endsWith(".go")) continue;
        const i = p.lastIndexOf("/");
        set.add(i < 0 ? "." : `./${p.slice(0, i)}`);
      }
      return [...set];
    },
    // A configured workDir or setup already decides where and how commands run.
    ...(workDir || o.setup ? {} : { moduleRuns: goModuleRuns }),
    untestedUnits: (repoDir, units, output) =>
      goUntested(join(repoDir, workDir), units, output).map((u) => posix.join(workDir, u)),
    forceFlagOnTests: (flag) =>
      `In tests, a flag is forced on with the featureflag test helpers, for example featureflag.IsEnabled(ctx, ${flag}) after featureflag.ContextWithFeatureFlag(ctx, ${flag}, true).`,
    deadCodeCommand: (units) => wrap(["staticcheck", "-checks", "U1000", ...units]),
    regenerateCommand: () => regen,
  };
}

export const goAdapter: TargetAdapter = createGoAdapter();
