// TypeScript target adapter (pnpm monorepo such as Grafana, jest, eslint).
import type { TargetAdapter } from "./adapter.ts";

const toPosix = (p: string) => p.replace(/\\/g, "/");
const eachLine = (output: string) => output.replace(/\r\n/g, "\n").split("\n");
const TS_FILE_RE = /\.tsx?$/;
const UNIT_RE = /^[\w@+./[\]-]+$/;
const TICK_MARKS = "✓✔";
const CROSS_MARKS = "✕✗✘";
const DURATION_RE = /\(\d+(?:\.\d+)?\s*m?s\)$/;

/** `<marker> name (12 ms)` -> `name`; null when the line does not start with one of `marks`. Linear time, no backtracking. */
function parseMarked(line: string, marks: string): string | null {
  const t = line.trim();
  const first = t.charAt(0);
  if (!first || !marks.includes(first)) return null;
  const rest = t.slice(1);
  if (!rest || rest.trimStart().length === rest.length) return null; // needs whitespace after the marker
  let name = rest.trim();
  const d = DURATION_RE.exec(name);
  if (d && d.index > 0 && name.slice(0, d.index).trimEnd().length < d.index) {
    name = name.slice(0, d.index).trimEnd();
  }
  return name || null;
}

export interface TypeScriptAdapterOpts {
  containerImage?: string;
  regenerateCommand?: string[] | null;
  generatedPaths?: string[];
}

export function createTypeScriptAdapter(o: TypeScriptAdapterOpts = {}): TargetAdapter {
  const regen = o.regenerateCommand ?? null;
  return {
    name: "typescript",
    testFileHint: "`*.test.ts(x)`, `*.spec.ts(x)`, `__tests__/`, `__mocks__/` or testdata file",
    containerImage: o.containerImage,
    ...(o.generatedPaths ? { generatedPaths: o.generatedPaths } : {}),
    isTestFile(path) {
      const p = toPosix(path);
      return (
        /\.(test|spec)\.tsx?$/.test(p) ||
        ["__tests__/", "__mocks__/", "testdata/"].some((d) => p.startsWith(d) || p.includes(`/${d}`))
      );
    },
    isGeneratedFile(path) {
      const p = toPosix(path);
      return p.endsWith(".gen.ts") || p.endsWith(".generated.ts") || p.startsWith("generated/") || p.includes("/generated/");
    },
    isBuildArtifact(path) {
      const segs = toPosix(path).split("/");
      return segs.includes("node_modules") || segs.includes("dist") || segs.includes("coverage") || segs[segs.length - 1]!.endsWith(".tsbuildinfo");
    },
    buildCommand: () => ["pnpm", "exec", "tsc", "--noEmit"],
    testCommand({ units, names }) {
      // jest's --findRelatedTests maps touched source files to the tests that import them.
      const base = ["pnpm", "exec", "jest", "--ci", "--verbose"];
      if (names?.length) {
        const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        base.push("--testNamePattern", `^(${escaped.join("|")})$`);
      }
      return [...base, "--findRelatedTests", ...units];
    },
    parseTestResults(output) {
      const out = new Set<string>();
      for (const line of eachLine(output)) {
        const name = parseMarked(line, TICK_MARKS);
        if (name) out.add(name);
      }
      return [...out];
    },
    parseTestFailures(output) {
      const out: string[] = [];
      for (const line of eachLine(output)) {
        const name = parseMarked(line, CROSS_MARKS);
        if (name) out.push(name);
      }
      return out;
    },
    noTestsRan: (output) => /No tests found/i.test(output),
    assertionPattern: /\b(expect\(|assert\.|toBe|toEqual)/,
    testDeclPattern: /^\s*(it|test)(\.\w+)?\(/,
    validateUnit(unit) {
      if (typeof unit !== "string" || !UNIT_RE.test(unit) || unit.startsWith("-") || unit.split("/").includes("..")) {
        throw new Error("invalid test unit");
      }
      return unit;
    },
    unitsFor(changed) {
      return [...new Set(changed.map(toPosix).filter((f) => TS_FILE_RE.test(f)))];
    },
    forceFlagOnTests: (flag) =>
      `In tests, a flag is forced on with \`config.featureToggles.${flag} = true\`, or, for OpenFeature, by mocking \`useBooleanFlagValue('${flag}', ...)\` to return true.`,
    deadCodeCommand: (units) => ["pnpm", "exec", "eslint", "--rule", "no-unused-vars:error", ...units],
    regenerateCommand: () => regen,
  };
}

export const typescriptAdapter: TargetAdapter = createTypeScriptAdapter();
