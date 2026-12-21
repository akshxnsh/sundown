import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderLogPage } from "./logPage.ts";
import { normalizeRepoUrl } from "./repoUrl.ts";
import { buildNightJson } from "./nightJson.ts";
import { renderReport } from "./render.ts";
import { trialNightLog } from "./testLog.ts";

const LOG_TEMPLATE = readFileSync(new URL("./log-template.html", import.meta.url), "utf8");
const TEMPLATE = readFileSync(new URL("./report-template.html", import.meta.url), "utf8");
const META = { date: "2026-12-19", runId: "run-1", rawHref: "run-1.jsonl" };
const SHA = "0123456789abcdef0123456789abcdef01234567";

test("log page escapes lines, keeps numbering across blank lines and anchors each row", () => {
  const text = `{"a":"<b>&'x'"}\n\n   \n{"b":2}\n`;
  const html = renderLogPage(text, META, LOG_TEMPLATE);
  assert.ok(html.includes("{&quot;a&quot;:&quot;&lt;b&gt;&amp;&#39;x&#39;&quot;}") && !html.includes("<b>"));
  assert.ok(html.includes('id="L1"') && html.includes('id="L4"') && !html.includes('id="L2"') && !html.includes('id="L3"') && !html.includes('id="L5"'));
  assert.ok(html.includes('<a href="#L4">4</a>'));
  assert.ok(html.includes("run run-1 · 2 lines") && html.includes("Night of 2026-12-19"));
  assert.ok(html.includes('href="index.html"') && html.includes('href="run-1.jsonl">Raw .jsonl'));
  assert.ok(!html.includes("This log has no events.") && !html.includes("{{"));
  assert.ok(html.includes("tr:target") && html.includes("overflow-wrap:anywhere"));
});

test("empty log shows the fixed line and no table", () => {
  const html = renderLogPage("\n\n", { ...META, runId: null }, LOG_TEMPLATE);
  assert.ok(html.includes("This log has no events.") && !html.includes("<table") && html.includes("0 lines"));
});

test("log template is self-contained and every th has a scope", () => {
  const html = renderLogPage("{}\n", META, LOG_TEMPLATE);
  assert.ok(!html.includes("http://") && !/<script/i.test(html) && !/https:\/\//.test(html) && !/@import|url\(/i.test(html));
  for (const m of LOG_TEMPLATE.matchAll(/\b(?:src|href)="([^"]*)"/g)) assert.match(m[1]!, /^(?:\{\{[\w.]+\}\}|#L\{\{item\.n\}\}|index\.html)$/);
  for (const m of html.matchAll(/<th\b[^>]*>/g)) assert.match(m[0], /scope="col"/);
});

test("report chips and footer point at log.html", () => {
  const night = buildNightJson(trialNightLog(), { rawLog: "x/trial.jsonl", configPath: "sundown.targets.yml", version: "0123456", date: "2026-12-19" });
  const html = renderReport(night, TEMPLATE);
  assert.ok(html.includes('href="log.html#L19"') && html.includes("log L19"));
  assert.ok(html.includes('<a href="log.html">Raw log</a>') && html.includes('href="x/trial.jsonl">Raw .jsonl'));
  assert.ok(html.includes("Config: sundown.targets.yml") && html.includes("Version: 0123456") && !html.includes("/blob/"));
});

test("footer links to config and commit only with a known repo and full sha", () => {
  const meta = { rawLog: "t.jsonl", configPath: "sundown.targets.yml", version: "0123456", date: "2026-12-19" };
  const linked = renderReport(buildNightJson(trialNightLog(), { ...meta, commit: SHA, repoUrl: "https://github.com/o/r" }), TEMPLATE);
  assert.ok(linked.includes(`<a href="https://github.com/o/r/blob/${SHA}/sundown.targets.yml">sundown.targets.yml</a>`));
  assert.ok(linked.includes(`<a href="https://github.com/o/r/commit/${SHA}">0123456</a>`));
  const noRepo = renderReport(buildNightJson(trialNightLog(), { ...meta, commit: SHA }), TEMPLATE);
  assert.ok(!noRepo.includes("/blob/") && !noRepo.includes("/commit/") && noRepo.includes("Version: 0123456"));
  const badRepo = renderReport(buildNightJson(trialNightLog(), { ...meta, commit: SHA, repoUrl: "https://evil.example/o/r" }), TEMPLATE);
  assert.ok(!badRepo.includes("evil.example"));
});

test("normalizeRepoUrl accepts ssh and https github urls and rejects the rest", () => {
  const want = "https://github.com/o/r";
  for (const u of ["git@github.com:o/r.git", "git@github.com:o/r", "https://github.com/o/r", "https://github.com/o/r.git", "https://github.com/o/r/", " https://github.com/o/r.git\n"]) {
    assert.equal(normalizeRepoUrl(u), want, u);
  }
  for (const u of ["http://github.com/o/r", "https://gitlab.com/o/r", "git@gitlab.com:o/r.git", "https://github.com/o", "https://github.com/o/r/x", "https://u:p@github.com/o/r", "https://github.com.evil.com/o/r", "https://github.com/o/..", "file:///o/r", "javascript:alert(1)", ""]) {
    assert.equal(normalizeRepoUrl(u), null, u);
  }
});
