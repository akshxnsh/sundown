import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { TargetConfig } from "../targets/config.ts";
import { discoverFlags } from "./discover.ts";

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

test("unknown style throws", () => {
  assert.throws(
    () => discoverFlags({ repoDir, target: target("magic", ["a.go"]), readFile: () => "" }),
    /unknown onByDefault style/,
  );
});

test("glob escaping the repo is rejected", () => {
  assert.throws(
    () => discoverFlags({ repoDir, target: target('Expression: "true"', ["../x.go"]), readFile: () => "" }),
    /escapes/,
  );
});
