import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TargetConfig } from "../targets/config.ts";
import { discoverFlags, readCardEntries } from "./discover.ts";

const repoDir = resolve("fake-repo");

function target(onByDefault: string, globs: string[], ageSource = "git"): TargetConfig {
  return {
    repo: "o/r",
    adapter: "go",
    localDir: "x",
    container: "",
    flagDiscovery: { globs, onByDefault, ageSource },
    regenerate: [],
    generatedPaths: [],
  };
}

const files = (m: Record<string, string>) => (p: string) => {
  for (const [k, v] of Object.entries(m)) if (resolve(repoDir, k) === p) return v;
  throw new Error(`ENOENT ${p}`);
};

const REGISTRY = `package featuremgmt
var flags = []FeatureFlag{
	{
		Name:        "alpha",
		Description: "on",
		Stage:       FeatureStageGeneralAvailability,
		Expression:  "true",
	},
	{
		Expression: "true",
		Stage:      FeatureStageGeneralAvailability,
		Name:       "beta",
	},
	{
		Name:       "off",
		Stage:      FeatureStageGeneralAvailability,
		Expression: "false",
	},
	{
		Name:       "experimental",
		Stage:      FeatureStageExperimental,
		Expression: "true",
	},
	{
		Name:  "nodefault",
		Stage: FeatureStageGeneralAvailability,
	},
}
`;

test("registryGo keeps GA entries with Expression true", () => {
  const got = discoverFlags({
    repoDir,
    target: target('Expression: "true"', ["pkg/registry.go"]),
    readFile: files({ "pkg/registry.go": REGISTRY }),
  });
  assert.deepEqual(got.map((c) => c.name), ["alpha", "beta"]);
  assert.equal(got[0]!.file, "pkg/registry.go");
  assert.equal(got[0]!.stage, "GeneralAvailability");
  assert.equal(got[0]!.line, 4);
  assert.equal(got[0]!.ageDays, undefined);
});

test("registryGo handles gofmt alignment, comments and nested braces (fixture)", () => {
  const text = readFileSync(resolve("fixtures/grafana-registry-sample.go.txt"), "utf8");
  const got = discoverFlags({
    repoDir,
    target: target('Expression: "true"', ["r.go"]),
    readFile: files({ "r.go": text }),
  });
  assert.deepEqual(got.map((c) => c.name), ["rememberUserOrgForSso"]);
  assert.equal(text.split("\n")[got[0]!.line - 1]!.includes('"rememberUserOrgForSso"'), true);
  assert.equal(got[0]!.owner, "identityAccessTeam");
});

test("registryGo: any field order, nested braces and trailing comments", () => {
  const src = `var f = []FeatureFlag{
\t{\n\t\tGenerate:     Generate{LegacyGo: true},
\t\tExpression:   "true", // on {by} default
\t\tStage:        FeatureStageGeneralAvailability,
\t\tName:         "zed",
\t},
}`;
  const got = discoverFlags({ repoDir, target: target('Expression: "true"', ["r.go"]), readFile: files({ "r.go": src }) });
  assert.deepEqual(got.map((c) => [c.name, c.line]), [["zed", 6]]);
});

test("registryGo finds >= 40 candidates on the real Grafana registry (skipped if absent)", (t) => {
  const real = resolve("../Sundown-targets/grafana/pkg/services/featuremgmt/registry.go");
  if (!existsSync(real)) return t.skip("real registry.go not present");
  const got = discoverFlags({
    repoDir: resolve("../Sundown-targets/grafana"),
    target: target('Expression: "true"', ["pkg/services/featuremgmt/registry.go"]),
  });
  assert.ok(got.length >= 40, `found ${got.length}`);
});

test("csv ageSource accepts Grafana toggles-gitlog.csv header (#name, created)", () => {
  const csv = "#name,created,deleted,hash,author\nalpha,2026-01-01T00:00:00Z,,abc,x\n";
  const got = discoverFlags({
    repoDir,
    target: target('Expression: "true"', ["pkg/registry.go"], "ages.csv"),
    readFile: files({ "pkg/registry.go": REGISTRY, "ages.csv": csv }),
    now: new Date("2026-01-11T00:00:00Z"),
  });
  assert.equal(got[0]!.ageDays, 10);
});

const MM = `package model
type FeatureFlags struct {
	TestFeature string
	NewThing    bool
	OldThing    bool
	Plain       bool
}

func (f *FeatureFlags) SetDefaults() {
	f.TestFeature = "off"
	f.NewThing = true
	f.OldThing = false
	f.Plain = true
}
`;

test("setDefaultsGo keeps fields set true in SetDefaults", () => {
  const got = discoverFlags({
    repoDir,
    target: target("assigned in SetDefaults", ["model/feature_flags.go"]),
    readFile: files({ "model/feature_flags.go": MM }),
  });
  assert.deepEqual(got.map((c) => [c.name, c.line]), [["NewThing", 4], ["Plain", 6]]);
});

test("csv ageSource gives ageDays; missing csv is skipped quietly", () => {
  const csv = "name,first_commit_date\nalpha,2026-01-01\nbeta,not a date\n";
  const now = new Date("2026-01-11T00:00:00Z");
  const read = files({ "pkg/registry.go": REGISTRY, "ages.csv": csv });
  const t = target('Expression: "true"', ["pkg/registry.go"], "ages.csv");
  const got = discoverFlags({ repoDir, target: t, readFile: read, now });
  assert.equal(got[0]!.ageDays, 10);
  assert.equal(got[1]!.ageDays, undefined);

  const missing = discoverFlags({
    repoDir,
    target: { ...t, flagDiscovery: { ...t.flagDiscovery, ageSource: "nope.csv" } },
    readFile: read,
    now,
  });
  assert.equal(missing.length, 2);
  assert.equal(missing[0]!.ageDays, undefined);
});

test("git ageSource uses injected gitAges; none found leaves ageDays undefined", () => {
  const now = new Date("2026-01-11T00:00:00Z");
  const read = files({ "pkg/registry.go": REGISTRY });
  let seen: { names: string[]; specs: string[] } | undefined;
  const gitAges = (_d: string, names: Iterable<string>, specs: string[]) => {
    seen = { names: [...names], specs };
    return new Map([["alpha", new Date("2026-01-01T00:00:00Z")]]);
  };
  const got = discoverFlags({ repoDir, target: target('Expression: "true"', ["pkg/registry.go"], "git log"), readFile: read, now, gitAges });
  assert.equal(got[0]!.ageDays, 10);
  assert.equal(got[1]!.ageDays, undefined);
  assert.deepEqual(seen, { names: ["alpha", "beta"], specs: ["pkg/registry.go"] });

  const none = discoverFlags({ repoDir, target: target('Expression: "true"', ["pkg/registry.go"], "git"), readFile: read, now, gitAges: () => new Map() });
  assert.equal(none[0]!.ageDays, undefined);

  discoverFlags({ repoDir, target: target('Expression: "true"', ["pkg/registry.go"], "git:other/x.go"), readFile: read, now, gitAges });
  assert.deepEqual(seen!.specs, ["other/x.go"]);
});

test("csv ageSource is preferred: gitAges is not called", () => {
  const csv = "name,first_commit_date\nalpha,2026-01-01\n";
  const got = discoverFlags({
    repoDir,
    target: target('Expression: "true"', ["pkg/registry.go"], "ages.csv"),
    readFile: files({ "pkg/registry.go": REGISTRY, "ages.csv": csv }),
    now: new Date("2026-01-11T00:00:00Z"),
    gitAges: () => {
      throw new Error("git must not be called");
    },
  });
  assert.equal(got[0]!.ageDays, 10);
});

test("unknown style throws", () => {
  assert.throws(
    () => discoverFlags({ repoDir, target: target("magic", ["a.go"]), readFile: () => "" }),
    /unknown onByDefault style/,
  );
});

const CARD = {
  globs: ["a.ts", "b.ts"],
  onByDefault: "free text",
  ageSource: "git",
  entryPattern: "flag\\(['\"](?<name>\\w*)['\"], (?<stage>\\w+)\\)",
  stageOk: ["GA", "Stable"],
};

const CARD_FILES = {
  "b.ts": `flag("twice", GA)\nflag("mixed", Beta)\n`,
  "a.ts": [
    `// flag("lineComment", GA)`,
    `/* flag("blockComment", GA)`,
    `*/ const url = 'http://x'; flag("one", GA)`,
    `flag("twice", Stable)`,
    `flag("mixed", GA)`,
    `flag("", GA)`,
  ].join("\n"),
};

test("readCardEntries skips comments and empty names, merges registrations and keeps the bad stage", () => {
  assert.deepEqual(readCardEntries(repoDir, CARD, files(CARD_FILES)), [
    { name: "one", file: "a.ts", line: 3, stage: "GA", ok: true },
    { name: "twice", file: "a.ts", line: 4, stage: "Stable", ok: true },
    { name: "mixed", file: "a.ts", line: 5, stage: "Beta", ok: false },
  ]);
});

test("readCardEntries: no stage group is ok; an uncaptured stage is not; empty matches end", () => {
  const read = files({ "a.ts": "on x\non y GA\n" });
  const fd = { ...CARD, globs: ["a.ts"] };
  assert.deepEqual(readCardEntries(repoDir, { ...fd, entryPattern: "^on (?<name>\\w+)" }, read).map((e) => [e.name, e.ok]), [["x", true], ["y", true]]);
  assert.deepEqual(readCardEntries(repoDir, { ...fd, entryPattern: "^on (?<name>\\w+)(?: (?<stage>\\w+))?" }, read).map((e) => [e.name, e.ok]), [["x", false], ["y", true]]);
  assert.deepEqual(readCardEntries(repoDir, { ...fd, entryPattern: "(?<name>z*)" }, read), []);
});

test("discoverFlags with entryPattern returns only ok entries, with ages, ignoring onByDefault", () => {
  const got = discoverFlags({
    repoDir,
    target: { ...target("free text", []), flagDiscovery: CARD },
    readFile: files(CARD_FILES),
    now: new Date("2026-01-11T00:00:00Z"),
    gitAges: () => new Map([["one", new Date("2026-01-01T00:00:00Z")]]),
  });
  assert.deepEqual(got, [
    { name: "one", file: "a.ts", line: 3, stage: "GA", ageDays: 10 },
    { name: "twice", file: "a.ts", line: 4, stage: "Stable" },
  ]);
});

test("registryGo honours stageOk", () => {
  const t = target('Expression: "true"', ["r.go"]);
  const got = discoverFlags({
    repoDir,
    target: { ...t, flagDiscovery: { ...t.flagDiscovery, stageOk: ["Experimental"] } },
    readFile: files({ "r.go": REGISTRY }),
  });
  assert.deepEqual(got.map((c) => c.name), ["experimental"]);
});

test("glob escaping the repo is rejected", () => {
  assert.throws(
    () => discoverFlags({ repoDir, target: target('Expression: "true"', ["../x.go"]), readFile: () => "" }),
    /escapes/,
  );
});
