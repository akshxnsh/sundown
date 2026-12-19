// Contract tests run against every adapter. To add an adapter: register it in index.ts, then add one entry to FIXTURES.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TargetAdapter } from "./adapter.ts";
import { adapterNames, getAdapter } from "./index.ts";
import { fakeAdapter } from "./fake.ts";

interface Fixture {
  /** Paths the adapter must (not) classify a given way. */
  isTestFile: { yes: string[]; no: string[] };
  isGeneratedFile: { yes: string[]; no: string[] };
  isBuildArtifact: { yes: string[]; no: string[] };
  /** Units validateUnit must accept. */
  goodUnits: string[];
  /** False for adapters whose validateUnit accepts anything (the fake one). */
  strictUnits: boolean;
  /** Sample outputs under fixtures/adapters/<dir>/ and what the parsers must return. */
  dir: string;
  passed: string[];
  failed: string[];
  noTestsSample: string;
  noTestsExpected: boolean;
}

const FIXTURES: Record<string, Fixture> = {
  go: {
    isTestFile: { yes: ["pkg/foo/foo_test.go", "testdata/a.txt", "pkg/testdata/a.json", "pkg\\foo\\foo_test.go"], no: ["pkg/foo/foo.go", "README.md"] },
    isGeneratedFile: { yes: ["api/x.pb.go"], no: ["pkg/foo/foo.go"] },
    isBuildArtifact: { yes: ["bin/app.exe", "pkg/foo.test", "a.out"], no: ["pkg/foo.go"] },
    goodUnits: [".", "./internal/foo", "./pkg/..."],
    strictUnits: true,
    dir: "go",
    passed: ["TestAlpha"],
    failed: ["TestBeta/sub", "TestBeta"],
    noTestsSample: "no-tests.txt",
    noTestsExpected: true,
  },
  typescript: {
    isTestFile: { yes: ["src/a.test.ts", "src/a.spec.tsx", "src/__tests__/a.ts", "pkg/__mocks__/b.ts", "src\\a.test.ts"], no: ["src/a.ts", "README.md"] },
    isGeneratedFile: { yes: ["src/types.gen.ts", "src/generated/a.ts", "src/x.generated.ts"], no: ["src/a.ts"] },
    isBuildArtifact: { yes: ["node_modules/a/index.js", "dist/a.js", "coverage/lcov.info", "tsconfig.tsbuildinfo"], no: ["src/a.ts"] },
    goodUnits: ["src/a.ts", "packages/foo/src/foo.test.ts", "packages/@scope/x.ts"],
    strictUnits: true,
    dir: "typescript",
    passed: ["adds numbers", "handles empty input"],
    failed: ["rejects bad input"],
    noTestsSample: "no-tests.txt",
    noTestsExpected: true,
  },
  fake: {
    isTestFile: { yes: ["a.spec.txt"], no: ["a.txt"] },
    isGeneratedFile: { yes: [], no: ["a.txt"] },
    isBuildArtifact: { yes: ["a.bin"], no: ["a.txt"] },
    goodUnits: ["a.spec.txt"],
    strictUnits: false,
    dir: "fake",
    passed: [],
    failed: [],
    noTestsSample: "no-tests.txt",
    noTestsExpected: false,
  },
};

const adapters = (): [string, TargetAdapter][] => [...adapterNames().map((n): [string, TargetAdapter] => [n, getAdapter(n)]), ["fake", fakeAdapter]];

const sample = (dir: string, file: string) => readFileSync(new URL(`../../fixtures/adapters/${dir}/${file}`, import.meta.url), "utf8");

const WEIRD = ["", "a".repeat(100_000), "ünï/çødé/日本語.ts", "../../etc/passwd", "a/../../b", "C:\\x\\y\\z_test.go", "\\\\srv\\share\\a.ts", "\0", "a\nb", "/".repeat(5000)];
const META = /[;|&$()`\n\r<>]/;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

test("every registered adapter has a fixtures entry", () => {
  for (const [n] of adapters()) assert.ok(FIXTURES[n], `add FIXTURES.${n} in conformance.test.ts`);
  assert.deepEqual(Object.keys(FIXTURES).sort(cmp), adapters().map(([n]) => n).sort(cmp));
});

for (const [name, a] of adapters()) {
  const f = FIXTURES[name];
  if (!f) continue;

  test(`${name}: path predicates never throw and agree on examples`, () => {
    for (const fn of ["isTestFile", "isGeneratedFile", "isBuildArtifact"] as const) {
      for (const w of WEIRD) assert.equal(typeof a[fn](w), "boolean", `${fn}(${JSON.stringify(w.slice(0, 20))})`);
      for (const p of f[fn].yes) assert.equal(a[fn](p), true, `${fn} yes ${p}`);
      for (const p of f[fn].no) assert.equal(a[fn](p), false, `${fn} no ${p}`);
    }
  });

  test(`${name}: commands are string arrays without shell metacharacters`, () => {
    const cmds: (string[] | null)[] = [
      a.buildCommand(),
      a.testCommand({ units: f.goodUnits }),
      a.testCommand({ units: f.goodUnits, verbose: true }),
      a.deadCodeCommand(f.goodUnits),
      a.regenerateCommand(),
    ];
    for (const c of cmds) {
      if (c === null) continue;
      assert.ok(Array.isArray(c) && c.length > 0);
      for (const w of c) {
        assert.equal(typeof w, "string");
        assert.ok(!META.test(w), `metacharacter in ${JSON.stringify(w)}`);
      }
    }
  });

  test(`${name}: validateUnit`, () => {
    for (const u of f.goodUnits) assert.equal(a.validateUnit(u), u);
    if (!f.strictUnits) return;
    for (const ch of [";", "|", "&", "$", "(", ")", "`", "\n"]) {
      assert.throws(() => a.validateUnit(`./a${ch}b`), `rejects ${JSON.stringify(ch)}`);
    }
    assert.throws(() => a.validateUnit("-flag"));
    assert.throws(() => a.validateUnit("--x=1"));
    assert.throws(() => a.validateUnit(""));
  });

  test(`${name}: output parsers on saved samples`, () => {
    const out = sample(f.dir, "test-output.txt");
    assert.deepEqual(a.parseTestResults(out), f.passed);
    assert.deepEqual(a.parseTestFailures(out), f.failed);
    assert.equal(a.noTestsRan(sample(f.dir, f.noTestsSample)), f.noTestsExpected);
    assert.deepEqual(a.parseTestResults(""), []);
    assert.deepEqual(a.parseTestFailures(""), []);
    assert.equal(a.noTestsRan(""), false);
    for (const w of WEIRD) {
      a.parseTestResults(w);
      a.parseTestFailures(w);
      a.noTestsRan(w);
    }
  });

  test(`${name}: assertionPattern and testDeclPattern are linear time`, () => {
    const N = 200_000;
    const hostile = [
      "a".repeat(N),
      " ".repeat(N),
      "(".repeat(N),
      "\t".repeat(N) + "x",
      "t.".repeat(N / 2),
      "func Test".repeat(N / 9),
      "it.".repeat(N / 3),
      "expect(".repeat(N / 7),
      "\n".repeat(N),
    ];
    for (const re of [a.assertionPattern, a.testDeclPattern]) {
      if (!re) continue;
      const t0 = performance.now();
      for (const s of hostile) re.test(s);
      assert.ok(performance.now() - t0 < 1000, `${re} took ${Math.round(performance.now() - t0)} ms`);
    }
  });
}
