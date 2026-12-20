import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { NightJson } from "./nightJson.ts";
import { renderIndex, renderReport, renderSlack, renderTemplate } from "./render.ts";

const TEMPLATE = readFileSync(new URL("./report-template.html", import.meta.url), "utf8");

const NIGHT: NightJson = {
  date: "2026-12-19",
  status: "completed_with_issues",
  repos: ["repo-a", "repo-b"],
  tiles: { durationSec: 3000, flagsProcessed: 3, prsReady: 1, held: 2, interruptionsRecovered: 1 },
  actions: ["Decide beta: <b>build</b> broke", "Review alpha"],
  timeline: {
    startIso: "2026-12-19T10:00:00Z",
    endIso: "2026-12-19T10:50:00Z",
    segments: [
      { kind: "flag", flag: "alpha", repo: "repo-a", outcome: "ready", startIso: "2026-12-19T10:00:00Z", endIso: "2026-12-19T10:15:00Z", label: "alpha: ready" },
      { kind: "wait", startIso: "2026-12-19T10:15:00Z", endIso: "2026-12-19T10:25:00Z", label: "Rate-limit wait 600s" },
      { kind: "repoSwitch", repo: "repo-b", startIso: "2026-12-19T10:25:00Z", endIso: "2026-12-19T10:25:00Z", label: "Switched to repo-b" },
      { kind: "gap", startIso: "2026-12-19T10:30:00Z", endIso: "2026-12-19T10:40:00Z", label: "interrupted → resumed" },
    ],
  },
  ready: [
    { repo: "repo-a", flag: "alpha", prUrl: "https://github.com/o/r/pull/7", linesRemoved: 12, filesChanged: 2, tests: "passed", court: "ready (attempt 1)", qualityGate: "OK" },
    { repo: null, flag: "unsafe", prUrl: "javascript:alert(1)", linesRemoved: null, filesChanged: null, tests: null, court: null, qualityGate: null },
  ],
  held: [
    { repo: "repo-b", flag: "beta", outcome: "held", anchor: "held-beta", reason: "build <b>broke</b>", evidence: ["line 17"], tried: [], openQuestion: null },
  ],
  skipped: [
    { repo: "repo-a", flag: "s1", reason: "flag name not supported" },
    { repo: "repo-a", flag: "s2", reason: "flag name not supported" },
    { repo: null, flag: "s3", reason: "baseline not usable" },
  ],
  quality: { perRepo: [{ repo: "repo-a", sonarFound: 0, sonarFixed: 0, tests: "1 passed, 0 failed", gate: "OK" }] },
  knowledge: [{ text: "run the build first", scope: "repo", repo: "repo-b" }, { text: "general tip", scope: "general" }],
  backlog: { queued: 3, remaining: ["dropped"] },
  metrics: { costUsd: null, tirionCalls: 1, sendBacks: 1, limitPauses: 1, limitWaitSec: 600 },
  links: { rawLog: "alpha.jsonl", config: null, version: "https://example.com/v1" },
};

test("engine escapes values, repeats each blocks and shows empty blocks", () => {
  assert.equal(renderTemplate("<p>{{a}}</p>", { a: `<i>"x" & 'y'</i>` }), "<p>&lt;i&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/i&gt;</p>");
  assert.equal(renderTemplate("<!--each xs-->[{{item.n}}]<!--/each-->", { xs: [{ n: 1 }, { n: "<" }] }), "[1][&lt;]");
  assert.equal(renderTemplate("<!--each xs-->{{item}},<!--/each-->", { xs: ["a", "b"] }), "a,b,");
  assert.equal(renderTemplate("<!--each xs--><!--each item.ys-->{{item}}<!--/each--><!--/each-->", { xs: [{ ys: [1, 2] }, { ys: [3] }] }), "123");
  assert.equal(renderTemplate("<!--empty xs-->none<!--/empty-->", { xs: [] }), "none");
  assert.equal(renderTemplate("<!--empty xs-->none<!--/empty-->", { xs: [1] }), "");
  assert.equal(renderTemplate("{{v}}", { v: null }), "—");
});

test("engine throws on unknown placeholders and malformed blocks", () => {
  assert.throws(() => renderTemplate("{{missing}}", {}), /unknown placeholder: missing/);
  assert.throws(() => renderTemplate("<!--each xs-->{{item.nope}}<!--/each-->", { xs: [{ a: 1 }] }), /unknown placeholder/);
  assert.throws(() => renderTemplate("{{item}}", {}), /unknown placeholder/);
  assert.throws(() => renderTemplate("<!--each xs-->x", { xs: [] }), /unclosed/);
  assert.throws(() => renderTemplate("<!--/each-->", {}), /unbalanced/);
  assert.throws(() => renderTemplate("<!--each xs-->x<!--/each-->", { xs: "no" }), /not a list/);
});

test("renderReport fills the template, escapes data and only links https URLs", () => {
  const html = renderReport(NIGHT, TEMPLATE);
  assert.ok(html.includes("Decide beta: &lt;b&gt;build&lt;/b&gt; broke"));
  assert.ok(!html.includes("<b>build</b>"));
  assert.ok(html.includes('id="held-beta"'));
  assert.ok(html.includes('<a href="https://github.com/o/r/pull/7">PR #7</a>'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes("javascript:alert(1)")); // shown as inert text
  assert.ok(html.includes('<a href="https://example.com/v1">'));
  assert.ok(html.includes("seg-ready") && html.includes("seg-wait") && html.includes("seg-gap") && html.includes("seg-switch"));
  assert.ok(html.includes("interrupted → resumed"));
  assert.ok(html.includes("repo: repo-b") && html.includes("general"));
  assert.ok(!/\{\{|<!--each|<!--empty/.test(html));
  assert.equal(html, renderReport(NIGHT, TEMPLATE)); // deterministic
});

test("renderReport groups skipped flags, shows the tile subtitle and caps actions", () => {
  const html = renderReport({ ...NIGHT, actions: Array.from({ length: 11 }, (_, i) => `act${i}`) }, TEMPLATE);
  assert.ok(html.includes("3 skipped by Scout"));
  assert.ok(html.includes("flag name not supported (2)") && html.includes("baseline not usable (1)"));
  assert.ok(html.includes("repo-a / s1"));
  assert.ok(html.includes("act7") && !html.includes("act8"));
  assert.ok(html.includes("and 3 more in the report"));
  assert.ok(renderReport({ ...NIGHT, skipped: [] }, TEMPLATE).includes("No flags skipped by Scout"));
});

test("renderSlack caps held flags and actions and mentions skipped count", () => {
  const held = Array.from({ length: 7 }, (_, i) => ({ ...NIGHT.held[0]!, flag: `h${i}`, anchor: `held-h${i}` }));
  const text = renderSlack({ ...NIGHT, held, actions: Array.from({ length: 6 }, (_, i) => `act${i}`) }, "https://r/");
  assert.ok(text.includes("h4") && !text.includes("- h5"));
  assert.ok(text.includes("and 2 more, see the report") && text.includes("and 1 more, see the report"));
  assert.ok(text.includes("3 flags skipped by Scout"));
});

test("renderReport shows the fixed empty lines", () => {
  const html = renderReport({ ...NIGHT, ready: [], held: [], actions: [], knowledge: [], timeline: { ...NIGHT.timeline, segments: [] } }, TEMPLATE);
  assert.ok(html.includes("No held flags tonight"));
  assert.ok(html.includes("No PRs ready tonight"));
});

test("template is self-contained: no http://, scripts or external src/href", () => {
  assert.ok(!TEMPLATE.includes("http://"));
  assert.ok(!/<script/i.test(TEMPLATE));
  assert.ok(!/https:\/\//.test(TEMPLATE));
  assert.ok(!/@import|url\(/i.test(TEMPLATE));
  for (const m of TEMPLATE.matchAll(/\b(?:src|href)="([^"]*)"/g)) assert.match(m[1]!, /^(\{\{[\w.]+\}\}|#.*)$/);
});

test("renderSlack gives plain text with anchors and never needs the network", () => {
  const text = renderSlack(NIGHT, "https://reports.example/2026-12-19/");
  assert.ok(text.startsWith("Sundown nightly report 2026-12-19: Completed with issues\n"));
  assert.ok(text.includes("3 flags processed, 1 PRs ready, 2 held or failed"));
  assert.ok(text.includes("- repo-a / alpha: https://github.com/o/r/pull/7"));
  assert.ok(text.includes("- beta (build <b>broke</b>): https://reports.example/2026-12-19/#held-beta"));
  assert.ok(text.includes("- Review alpha"));
  assert.ok(text.trimEnd().endsWith("Full report: https://reports.example/2026-12-19/"));
});

test("renderIndex lists newest first and escapes", () => {
  const html = renderIndex([
    { date: "2026-12-18", status: "completed", ready: 1, held: 0, href: "2026-12-18/index.html" },
    { date: "2026-12-19", status: "stopped", ready: 0, held: 2, href: "javascript:x" },
    { date: "<i>", status: "completed", ready: 0, held: 0, href: "a.html" },
  ]);
  assert.ok(html.indexOf("2026-12-19") < html.indexOf("2026-12-18"));
  assert.ok(html.includes('<a href="2026-12-18/index.html">'));
  assert.ok(!html.includes("javascript:"));
  assert.ok(html.includes("&lt;i&gt;"));
  assert.ok(!html.includes("<script"));
});
