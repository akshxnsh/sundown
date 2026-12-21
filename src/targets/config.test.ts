import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterFor, loadNightConfig, loadTargets, parseTargets, parseYamlSubset, renderPrTitle, sonarProjectKeyFor } from "./config.ts";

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
  assert.equal(g.generatedPaths.length, 8);
  assert.equal(t["grafana-ts"]!.adapter, "typescript");
  assert.equal(t["grafana-ts"]!.container, "node:22");
  const m = t.mattermost!;
  assert.equal(m.container, "sundown-go-target:1.27");
  assert.equal(m.baseBranch, "master");
  assert.equal(m.workDir, "server");
  assert.equal(m.network, "container:sundown-pg");
  assert.equal(t["grafana-go"]!.baseBranch, "main");
  assert.equal(m.flagDiscovery.onByDefault, "SetDefaults sets f.X = true");
  assert.equal(m.flagDiscovery.ageSource, "git log");
  assert.deepEqual(m.flagDiscovery.globs, ["server/public/model/feature_flags.go"]);
});

test("sonar project key: derived from repo, overridden by sonarProjectKey", () => {
  const d = parseTargets(minimal())!.t!;
  assert.equal(d.sonarProjectKey, undefined);
  assert.equal(sonarProjectKeyFor(d), "o_n");
  assert.equal(sonarProjectKeyFor({ repo: "akshxnsh/sundown-grafana" }), "akshxnsh_sundown-grafana");
  const o = parseTargets(minimal("  sonarProjectKey: custom_key"))!.t!;
  assert.equal(o.sonarProjectKey, "custom_key");
  assert.equal(sonarProjectKeyFor(o), "custom_key");
  assert.throws(() => parseTargets(minimal("  sonarProjectKey: 'a b'")), /sonarProjectKey/);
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

const card = (lines: string) => minimal().replace("    ageSource: y", `    ageSource: y\n${lines}`);

test("flag card keys are optional and parsed; single-quoted backslashes are kept", () => {
  const plain = parseTargets(minimal()).t!.flagDiscovery;
  assert.deepEqual([plain.entryPattern, plain.stageOk, plain.forceOnHint], [undefined, undefined, undefined]);
  const fd = parseTargets(card("    entryPattern: 'flag\\(\"(?<name>\\w+)\", (?<stage>\\w+)\\)'\n    stageOk:\n      - GA\n    forceOnHint: 'set {flag}'\n")).t!.flagDiscovery;
  assert.equal(fd.entryPattern, 'flag\\("(?<name>\\w+)", (?<stage>\\w+)\\)');
  assert.deepEqual(fd.stageOk, ["GA"]);
  assert.equal(fd.forceOnHint, "set {flag}");
});

test("flag card keys are validated", () => {
  const bad = (lines: string, re: RegExp) => assert.throws(() => parseTargets(card(lines)), re, lines);
  bad("    entryPattern: '(?<name>'\n", /does not compile/);
  bad("    entryPattern: '(\\w+)'\n", /named group/);
  bad("    entryPattern: '\\(?<name>'\n", /named group/);
  bad(`    entryPattern: '(?<name>a)${"a".repeat(500)}'\n`, /too long/);
  bad("    entryPattern: '(?<name>a)(?<stage>b)'\n", /stageOk is required/);
  bad("    stageOk: GA\n", /stageOk must be a list/);
  bad("    stageOk:\n      - ''\n", /stageOk items/);
  bad(`    forceOnHint: '${"a".repeat(501)}'\n`, /forceOnHint is too long/);
  bad('    forceOnHint: "a\\nb"\n', /single line/);
});

test("adapterFor uses forceOnHint, replacing every {flag}", () => {
  const a = adapterFor(parseTargets(card("    forceOnHint: 'set {flag}; unset {flag}'\n")).t!);
  assert.equal(a.forceFlagOnTests("x$&"), "set x$&; unset x$&");
  const plain = adapterFor(parseTargets(minimal()).t!);
  assert.match(plain.forceFlagOnTests("my_flag"), /my_flag/);
});

test("maxReadSiteFiles is parsed, optional, and must be a positive whole number", () => {
  assert.equal(parseTargets(minimal("  maxReadSiteFiles: 20\n")).t!.maxReadSiteFiles, 20);
  assert.equal(parseTargets(minimal()).t!.maxReadSiteFiles, undefined);
  assert.throws(() => parseTargets(minimal("  maxReadSiteFiles: 0\n")), /maxReadSiteFiles/);
  assert.throws(() => parseTargets(minimal("  maxReadSiteFiles: many\n")), /maxReadSiteFiles/);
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
  assert.equal(shipped.mattermost!.buildTimeoutSec, 1200);
  assert.deepEqual(shipped.mattermost!.build, ["go", "build", "./channels/..."]);
  assert.deepEqual(shipped.mattermost!.generatedPaths, []);
});

test("courtParallel is optional and must be a whole number from 1 to 4", () => {
  assert.equal(parseTargets(minimal()).t!.courtParallel, undefined);
  assert.equal(parseTargets(minimal("  courtParallel: 1\n")).t!.courtParallel, 1);
  assert.equal(parseTargets(minimal("  courtParallel: 4\n")).t!.courtParallel, 4);
  for (const bad of ["0", "5", "2.5", "-1", "two"]) {
    assert.throws(() => parseTargets(minimal(`  courtParallel: ${bad}\n`)), /courtParallel/);
  }
});

test("baseBranch defaults to main and can be overridden", () => {
  assert.equal(parseTargets(minimal()).t!.baseBranch, "main");
  assert.equal(parseTargets(minimal("  baseBranch: master\n")).t!.baseBranch, "master");
  assert.throws(() => parseTargets(minimal("  baseBranch: a..b\n")), /baseBranch/);
});

test("workDir, setup, network and containerEnv are parsed and validated", () => {
  const t = parseTargets(minimal("  workDir: server/\n  setup: go work init && go work use .\n  network: container:sundown-pg\n  containerEnv:\n    A_B: x y\n")).t!;
  assert.equal(t.workDir, "server");
  assert.equal(t.setup, "go work init && go work use .");
  assert.equal(t.network, "container:sundown-pg");
  assert.deepEqual(t.containerEnv, { A_B: "x y" });
  const plain = parseTargets(minimal()).t!;
  assert.equal(plain.workDir, undefined);
  assert.equal(plain.network, undefined);
  assert.deepEqual(parseTargets(minimal("  setup:\n    - go\n    - work\n")).t!.setup, ["go", "work"]);
  for (const bad of ["../x", "/abs", "a/../b", "a b", "a;b", "C:\\x"]) {
    assert.throws(() => parseTargets(minimal(`  workDir: "${bad.replace(/\\/g, "\\\\")}"\n`)), /workDir/, bad);
  }
  assert.throws(() => parseTargets(minimal("  network: \"x; rm\"\n")), /network/);
  assert.throws(() => parseTargets(minimal("  containerEnv:\n    A-B: x\n")), /containerEnv/);
});

test("adapterFor wraps go commands for workDir/setup and passes network and env", () => {
  const a = adapterFor(parseTargets(minimal("  container: golang:9\n  workDir: server\n  setup: go work init\n  network: container:pg\n  containerEnv:\n    K: v\n  build:\n    - go\n    - build\n    - ./channels/...\n")).t!);
  assert.deepEqual(a.buildCommand(), ["sh", "-c", "cd 'server' && { ( go work init ) || [ -f go.work ]; } && 'go' 'build' './channels/...'"]);
  assert.equal(a.containerOpts?.network, "container:pg");
  assert.equal(a.containerOpts?.env?.K, "v");
  assert.ok(a.containerOpts?.env?.GITALY_TESTING_GIT_BINARY);
  assert.deepEqual(a.unitsFor(["server/channels/app/x.go", "other/y.go"]), ["./channels/app"]);
});

test("pr config defaults reproduce today's title", () => {
  const pr = parseTargets(minimal()).t!.pr;
  assert.deepEqual(pr, { titleTemplate: "Remove feature flag {flag}", area: "Feature toggles", branchPrefix: "sundown/", labels: [] });
  assert.equal(renderPrTitle(pr, "my_flag"), "Remove feature flag my_flag");
  assert.throws(() => renderPrTitle(pr, "bad flag"), /invalid flag name/);
  const o = parseTargets(minimal("  pr:\n    area: Auth\n    branchPrefix: team/x/\n    labels:\n      - cleanup\n    bodyFooter: 'See docs'\n")).t!.pr;
  assert.equal(o.area, "Auth");
  assert.equal(o.branchPrefix, "team/x/");
  assert.deepEqual(o.labels, ["cleanup"]);
  assert.equal(o.bodyFooter, "See docs");
});

test("shipped Grafana targets use the Grafana title; Mattermost keeps the default", () => {
  const t = loadTargets("sundown.targets.yml");
  for (const k of ["grafana-go", "grafana-ts"]) {
    assert.equal(renderPrTitle(t[k]!.pr, "newFlag"), "Feature toggles: Remove newFlag feature toggle");
  }
  assert.equal(renderPrTitle(t.mattermost!.pr, "newFlag"), "Remove feature flag newFlag");
});

test("rejects bad pr templates and keys", () => {
  const bad = (tpl: string) => minimal(`  pr:\n    titleTemplate: ${tpl}\n`);
  assert.throws(() => parseTargets(bad("\"Remove {name}\"")), /placeholder/);
  assert.throws(() => parseTargets(bad("\"Remove {flag\"")), /placeholder|brace/);
  assert.throws(() => parseTargets(bad("\"Remove {flag}\\nmore\"")), /single line/);
  assert.throws(() => parseTargets(bad("\"[x](http://e.com) {flag}\"")), /links/);
  assert.throws(() => parseTargets(bad(`"${"a".repeat(201)} {flag}"`)), /too long/);
  assert.throws(() => parseTargets(minimal("  pr:\n    bogus: 1\n")), /unknown key "bogus"/);
  assert.throws(() => parseTargets(minimal("  pr:\n    branchPrefix: ../x/\n")), /branchPrefix/);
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

function nightFile(text: string): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "night-cfg-"));
  writeFileSync(join(dir, "night.yml"), text);
  return { path: "night.yml", dir };
}
const known = parseTargets(minimal() + "u:\n  repo: o/m\n  adapter: go\n  localDir: ../m\n  flagDiscovery:\n    globs:\n      - a/*.go\n    onByDefault: x\n    ageSource: y\n");

test("loadNightConfig reads the ordered list, end time and default estimate", () => {
  const a = nightFile('repos:\n  - u\n  - t\nendTime: "07:30"\n');
  assert.deepEqual(loadNightConfig(a.path, known, a.dir), { repos: ["u", "t"], endTime: "07:30", flagEstimateMin: 40 });
  const b = nightFile('repos:\n  - t\nendTime: "00:00"\nflagEstimateMin: 240\n');
  assert.deepEqual(loadNightConfig(b.path, known, b.dir), { repos: ["t"], endTime: "00:00", flagEstimateMin: 240 });
  const c = nightFile('repos:\n  - t\nendTime: "23:59"\nflagEstimateMin: 5\n');
  assert.deepEqual(loadNightConfig(c.path, known, c.dir), { repos: ["t"], endTime: "23:59", flagEstimateMin: 5 });
});

test("loadNightConfig rejects bad input and names the field", () => {
  const bad = (text: string, re: RegExp) => {
    const f = nightFile(text);
    assert.throws(() => loadNightConfig(f.path, known, f.dir), re);
  };
  bad('endTime: "07:00"\n', /repos/);
  bad('repos:\nendTime: "07:00"\n', /repos/);
  bad('repos:\n  - nope\nendTime: "07:00"\n', /repos\[0\].*nope/);
  bad('repos:\n  - t\n  - t\nendTime: "07:00"\n', /repos\[1\].*duplicate/);
  bad("repos:\n  - t\n", /endTime/);
  for (const t of ["7:00", "24:00", "07:60", "0700", "abc"]) bad(`repos:\n  - t\nendTime: "${t}"\n`, /endTime/);
  for (const n of ["4", "241", "1.5", "x", "-5"]) bad(`repos:\n  - t\nendTime: "07:00"\nflagEstimateMin: ${n}\n`, /flagEstimateMin/);
  bad('repos:\n  - t\nendTime: "07:00"\nextra: 1\n', /unknown key "extra"/);
  const f = nightFile('repos:\n  - t\nendTime: "07:00"\n');
  assert.throws(() => loadNightConfig("../outside.yml", known, f.dir), /escapes/);
});

test("loads the shipped sundown.night.yml", () => {
  const t = loadTargets("sundown.targets.yml");
  assert.deepEqual(loadNightConfig("sundown.night.yml", t, process.cwd()), { repos: ["grafana-go", "mattermost"], endTime: "07:00", flagEstimateMin: 40, minHours: 6.25 });
});

test("loadNightConfig parses minHours and rejects out-of-range or non-numeric values", () => {
  const ok = nightFile('repos:\n  - t\nendTime: "07:00"\nminHours: 6.25\n');
  assert.equal(loadNightConfig(ok.path, known, ok.dir).minHours, 6.25);
  const none = nightFile('repos:\n  - t\nendTime: "07:00"\n');
  assert.equal("minHours" in loadNightConfig(none.path, known, none.dir), false);
  for (const n of ["0.1", "13", "abc"]) {
    const f = nightFile(`repos:\n  - t\nendTime: "07:00"\nminHours: ${n}\n`);
    assert.throws(() => loadNightConfig(f.path, known, f.dir), /minHours/);
  }
});
