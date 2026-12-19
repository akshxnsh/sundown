// Go target adapter.
import { shQuote } from "../tools/godocker.ts";
import { safePackagePath } from "../validate.ts";
import { trimEndChars, trimStartChars } from "../text.ts";
import type { TargetAdapter } from "./adapter.ts";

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
    forceFlagOnTests: (flag) =>
      `In tests, a flag is forced on with the featureflag test helpers, for example featureflag.IsEnabled(ctx, ${flag}) after featureflag.ContextWithFeatureFlag(ctx, ${flag}, true).`,
    deadCodeCommand: (units) => wrap(["staticcheck", "-checks", "U1000", ...units]),
    regenerateCommand: () => regen,
  };
}

export const goAdapter: TargetAdapter = createGoAdapter();
