import { test } from "node:test";
import assert from "node:assert/strict";
import { adapterFor, loadTargets, parseTargets, parseYamlSubset } from "./config.ts";

const minimal = (extra = "") => `
t:
  repo: o/n
  adapter: go
  localDir: ../n
  flagDiscovery:
    globs:
      - a/*.go
    onByDefault: x
    ageSource: y
${extra}`;

test("loads the shipped sundown.targets.yml", () => {
  const t = loadTargets("sundown.targets.yml");
  assert.deepEqual(Object.keys(t), ["grafana-go", "grafana-ts", "mattermost"]);
  const g = t["grafana-go"]!;
  assert.equal(g.repo, "akshxnsh/sundown-grafana");
  assert.equal(g.container, "sundown-go-target:1.27");
  assert.deepEqual(g.regenerate, ["make", "gen-feature-toggles"]);
  assert.equal(g.flagDiscovery.onByDefault, 'Expression: "true" and Stage GeneralAvailability');
  assert.equal(g.generatedPaths.length, 5);
  assert.equal(t["grafana-ts"]!.adapter, "typescript");
  assert.equal(t["grafana-ts"]!.container, "node:22");
  const m = t.mattermost!;
  assert.equal(m.container, "");
  assert.equal(m.flagDiscovery.onByDefault, "SetDefaults sets f.X = true");
  assert.equal(m.flagDiscovery.ageSource, "git log");
  assert.deepEqual(m.flagDiscovery.globs, ["server/public/model/feature_flags.go"]);
});

test("parses comments, quotes and plain scalars", () => {
  const d = parseYamlSubset(`# top\na: plain text # trailing\nb: "q # not comment"\nc: 'it''s'\nl:\n  - one\n  - "two" # c\n`);
  assert.deepEqual({ ...d }, { a: "plain text", b: "q # not comment", c: "it's", l: ["one", "two"] });
});

test("adapterFor applies config overrides", () => {
  const cfg = parseTargets(minimal("  container: golang:9\n  regenerate:\n    - make\n    - gen\n  generatedPaths:\n    - x/*.go\n"));
  const a = adapterFor(cfg.t!);
  assert.equal(a.containerImage, "golang:9");
  assert.deepEqual(a.regenerateCommand(), ["make", "gen"]);
  assert.deepEqual(a.generatedPaths, ["x/*.go"]);
  const plain = adapterFor(parseTargets(minimal()).t!);
  assert.equal(plain.regenerateCommand(), null);
});

test("build and buildTimeoutSec are parsed and applied by adapterFor", () => {
  const cfg = parseTargets(minimal("  build:\n    - go\n    - build\n    - ./pkg/...\n  buildTimeoutSec: 900\n"));
  assert.deepEqual(cfg.t!.build, ["go", "build", "./pkg/..."]);
  assert.equal(cfg.t!.buildTimeoutSec, 900);
  const a = adapterFor(cfg.t!);
  assert.deepEqual(a.buildCommand(), ["go", "build", "./pkg/..."]);
  assert.equal(a.buildTimeoutSec, 900);
  const plain = adapterFor(parseTargets(minimal()).t!);
  assert.deepEqual(plain.buildCommand(), ["go", "build", "./..."]);
  assert.equal(plain.buildTimeoutSec, undefined);
  assert.throws(() => parseTargets(minimal("  buildTimeoutSec: soon\n")), /buildTimeoutSec/);
  const shipped = loadTargets("sundown.targets.yml");
  assert.deepEqual(shipped["grafana-ts"]!.build, ["pnpm", "exec", "tsc", "--noEmit"]);
  assert.equal(shipped.mattermost!.buildTimeoutSec, 900);
});

test("rejects bad indentation", () => {
  assert.throws(() => parseTargets("t:\n   repo: o/n\n"), /bad indentation/);
  assert.throws(() => parseTargets("t:\n      repo: o/n\n"), /bad indentation/);
  assert.throws(() => parseTargets("t:\n\trepo: o/n\n"), /tabs/);
  assert.throws(() => parseTargets("  t:\n    repo: o/n\n"), /top level/);
  assert.throws(() => parseTargets(minimal("  repo2: x\n    deeper: y\n")), /bad indentation/);
});

test("rejects unknown keys, bad values and unsupported syntax", () => {
  assert.throws(() => parseTargets(minimal("  bogus: 1\n")), /unknown key "bogus"/);
  assert.throws(() => parseTargets(minimal().replace("onByDefault: x", "onByDefault: x\n    nope: 1")), /unknown key "nope"/);
  assert.throws(() => parseTargets(minimal().replace("adapter: go", "adapter: cobol")), /unknown adapter/);
  assert.throws(() => parseTargets(minimal().replace("o/n", "nope")), /owner\/name/);
  assert.throws(() => parseTargets(minimal().replace("  repo: o/n\n", "")), /repo is required/);
  assert.throws(() => parseTargets(minimal("  generatedPaths: [a, b]\n")), /unsupported YAML/);
  assert.throws(() => parseTargets(minimal("  regenerate: |\n")), /unsupported YAML/);
  assert.throws(() => parseTargets(minimal("  baseline: \"open\n")), /unterminated/);
  assert.throws(() => parseTargets("t:\n  repo: a\n  repo: b\n"), /duplicate key/);
  assert.throws(() => parseTargets("t:\n  - x\n  y: 1\n"), /expected a `- item`/);
});
