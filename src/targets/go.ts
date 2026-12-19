// Go target adapter.
import { safePackagePath } from "../validate.ts";
import type { TargetAdapter } from "./adapter.ts";

const toPosix = (p: string) => p.replace(/\\/g, "/");
const eachLine = (output: string) => output.replace(/\r\n/g, "\n").split("\n");

export interface GoAdapterOpts {
  containerImage?: string;
  regenerateCommand?: string[] | null;
}

export function createGoAdapter(o: GoAdapterOpts = {}): TargetAdapter {
  const regen = o.regenerateCommand ?? null;
  return {
    name: "go",
    testFileHint: "`_test.go` file or testdata",
    get containerImage() {
      return process.env.SUNDOWN_GO_DOCKER || o.containerImage;
    },
    containerOpts: {
      env: { GITALY_TESTING_GIT_BINARY: "/usr/bin/git" },
      volumes: ["sundown-gomod:/go/pkg/mod", "sundown-gocache:/root/.cache/go-build"],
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
    buildCommand: () => ["go", "build", "./..."],
    testCommand({ units, names, verbose }) {
      if (names?.length) return ["go", "test", ...units, "-v", "-count=1", "-run", `^(${names.join("|")})$`];
      if (verbose) return ["go", "test", ...units, "-v", "-count=1"];
      return ["go", "test", ...units];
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
    validateUnit: safePackagePath,
    unitsFor(changed) {
      const set = new Set<string>();
      for (const f of changed) {
        const p = toPosix(f);
        if (!p.endsWith(".go")) continue;
        const i = p.lastIndexOf("/");
        set.add(i < 0 ? "." : `./${p.slice(0, i)}`);
      }
      return [...set];
    },
    forceFlagOnTests: (flag) =>
      `In tests, a flag is forced on with the featureflag test helpers, for example featureflag.IsEnabled(ctx, ${flag}) after featureflag.ContextWithFeatureFlag(ctx, ${flag}, true).`,
    deadCodeCommand: (units) => ["staticcheck", "-checks", "U1000", ...units],
    regenerateCommand: () => regen,
  };
}

export const goAdapter: TargetAdapter = createGoAdapter();
