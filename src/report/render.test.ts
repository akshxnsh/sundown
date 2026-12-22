import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildNightJson } from "./nightJson.ts";
import type { NightJson } from "./nightJson.ts";
import { renderIndex, renderReport, renderSlack, renderTemplate } from "./render.ts";
import { mk, rehearsalSpecs, SETUP_FAILED_REASON, trialNightLog } from "./testLog.ts";
import type { Spec } from "./testLog.ts";
import { buildView, hms } from "./view.ts";

const TEMPLATE = readFileSync(new URL("./report-template.html", import.meta.url), "utf8");
const META = { rawLog: "../x/trial.jsonl", configPath: "sundown.targets.yml", version: "abc1234", date: "2026-12-19" };

function trial(): NightJson {
  return buildNightJson(trialNightLog(), META);
}

test("engine escapes values, repeats each blocks, nests, and shows empty and if blocks", () => {
  assert.equal(renderTemplate("<p>{{a}}</p>", { a: `<i>"x" & 'y'</i>` }), "<p>&lt;i&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/i&gt;</p>");
  assert.equal(renderTemplate("<!--each xs-->[{{item.n}}]<!--/each-->", { xs: [{ n: 1 }, { n: "<" }] }), "[1][&lt;]");
  assert.equal(renderTemplate("<!--each xs-->{{item}},<!--/each-->", { xs: ["a", "b"] }), "a,b,");
  assert.equal(renderTemplate("<!--each xs--><!--each item.ys-->{{item}}<!--/each--><!--/each-->", { xs: [{ ys: [1, 2] }, { ys: [3] }] }), "123");
  assert.equal(renderTemplate("<!--empty xs-->none<!--/empty-->", { xs: [] }), "none");
  assert.equal(renderTemplate("<!--empty xs-->none<!--/empty-->", { xs: [1] }), "");
  assert.equal(renderTemplate("<!--if v-->yes<!--/if-->", { v: true }), "yes");
  assert.equal(renderTemplate("<!--if v-->yes<!--/if-->", { v: false }), "");
  assert.equal(renderTemplate("<!--if v-->yes<!--/if-->", { v: [] }), "");
  assert.equal(renderTemplate("<!--if v-->yes<!--/if-->", { v: null }), "");
  assert.equal(renderTemplate("<!--each xs--><!--if item.on-->{{item.n}}<!--/if--><!--/each-->".replace("item.on", "item.on"), { xs: [{ on: true, n: 1 }, { on: false, n: 2 }] }), "1");
  assert.equal(renderTemplate("{{v}}", { v: null }), "—");
});

test("engine throws on unknown placeholders and malformed blocks", () => {
  assert.throws(() => renderTemplate("{{missing}}", {}), /unknown placeholder: missing/);
  assert.throws(() => renderTemplate("<!--if missing-->x<!--/if-->", {}), /unknown placeholder/);
  assert.throws(() => renderTemplate("<!--each xs-->{{item.nope}}<!--/each-->", { xs: [{ a: 1 }] }), /unknown placeholder/);
  assert.throws(() => renderTemplate("{{item}}", {}), /unknown placeholder/);
  assert.throws(() => renderTemplate("<!--each xs-->x", { xs: [] }), /unclosed/);
  assert.throws(() => renderTemplate("<!--/each-->", {}), /unbalanced/);
  assert.throws(() => renderTemplate("<!--each xs-->x<!--/if-->", { xs: [] }), /unbalanced/);
  assert.throws(() => renderTemplate("<!--each xs-->x<!--/each-->", { xs: "no" }), /not a list/);
});

test("trial-night-like report has the final format and no placeholders left", () => {
  const html = renderReport(trial(), TEMPLATE);
  assert.ok(!html.includes("Mockup") && !html.includes("dashed") && !html.includes("{{") && !/<!--(each|empty|if)/.test(html));
  assert.ok(html.includes("<h1>Sundown Morning Report</h1>"));
  assert.ok(html.includes("Night of 19 Dec 2026 · repo grafana-go · run time 32m 9s, unattended"));
  assert.ok(html.includes("<b>2</b><span>flags worked</span>") && html.includes("<b>1</b><span>PR ready</span>"));
  assert.ok(html.includes("<b>4</b><span>skipped</span>") && html.includes("<b>0</b><span>interruptions</span>"));
  assert.ok(html.includes('id="flag-readyflag"') && html.includes('id="flag-usesessionstorageforredirection"'));
  assert.ok(html.includes('<a href="https://github.com/o/r/pull/7">#7</a>'));
  assert.ok(html.includes("34 lines removed across 8 files"));
  assert.ok(html.includes("Pull request #7 is open for review. Nothing was merged."));
  assert.ok(html.includes("Review and merge PR #7"));
  assert.ok(html.includes("Approved on the first attempt, no send-backs"));
  assert.ok(html.includes("Quality gate passed") && html.includes(", 0 new issues"));
  assert.ok(html.includes("Age 817 days · owner identityAccessTeam · defined at "));
  assert.ok(html.includes("pkg/services/featuremgmt/registry.go:1393"));
  assert.ok(html.includes('href="log.html#L19"') && html.includes("log L19"));
  assert.ok(html.includes("OAuth login redirect tests fail") && html.includes(" when the flag is removed."));
  assert.ok(html.includes("<li>TestOAuthLogin_Redirect</li>") && !html.includes("(touched units)") && !html.includes("TestLo<"));
  assert.ok(html.includes("The log cut this list short, so more tests may have failed."));
  assert.ok(html.includes("Surgeon sent 2 prompts to Tirion. Test Medic ran. Tests still failed."));
  assert.ok(html.includes("Decide: keep the flag, or fix the tests by hand and let Sundown retry"));
  assert.ok(html.includes("FLAG 2 OF 2 · grafana-go"));
  assert.ok(html.includes("0 min") && html.includes("10 min") && html.includes("20 min") && html.includes("30 min") && !html.includes("40 min"));
  assert.ok(html.includes("No interruptions and no rate-limit waits this night.") && html.includes("Clock times: 17:03 to 17:35 UTC."));
  assert.ok(html.includes("Skipped by Scout (4)"));
  assert.ok(html.includes("Flag name format not supported yet (namespaced or unusual)"));
  assert.ok(html.includes("No code in this repo reads the flag, so there is no test to check the removal against"));
  assert.ok(html.includes("Not recorded"));
  assert.ok(html.includes("Version: abc1234") && html.includes("Every figure comes from the run log."));
  assert.equal(html, renderReport(trial(), TEMPLATE));
});

test("every th has a scope", () => {
  const html = renderReport(trial(), TEMPLATE);
  for (const m of html.matchAll(/<th\b[^>]*>/g)) assert.match(m[0], /scope="col"/);
  for (const m of renderIndex([]).matchAll(/<th\b[^>]*>/g)) assert.match(m[0], /scope="col"/);
});

test("zero-flag night shows every fixed empty line", () => {
  const html = renderReport(buildNightJson(mk([["10:00:00", "system", "run_start", undefined, { target: "r" }], ["10:01:00", "system", "run_summary", undefined, {}]]), META), TEMPLATE);
  assert.ok(html.includes("No flags were worked tonight."));
  assert.ok(html.includes("No flags to show on the timeline."));
  assert.ok(html.includes("Scout skipped no flags tonight.") && html.includes("Skipped by Scout (0)"));
  assert.ok(html.includes("<b>0</b><span>flags worked</span>"));
  assert.ok(!html.includes("<table"));
  assert.ok(!html.includes("{{"));
});

test("header names one repo, several repos or none", () => {
  const one = renderReport(trial(), TEMPLATE);
  assert.ok(one.includes("· repo grafana-go ·") && !one.includes("repos grafana-go"));
  const three = buildNightJson(mk([["10:00:00", "system", "run_start", undefined, { target: "a" }], ["10:01:00", "system", "run_start", undefined, { target: "b" }], ["10:02:00", "system", "run_start", undefined, { target: "c" }]]), META);
  const html = renderReport(three, TEMPLATE);
  assert.ok(html.includes("· repos a, b, c ·") && html.includes("repo b") === false);
  assert.ok(html.includes("Repo switch") === false);
  const none = renderReport(buildNightJson(mk([["10:00:00", "system", "step_start", "x"]]), META), TEMPLATE);
  assert.ok(none.includes("no repo recorded"));
});

test("timeline shows interruptions, rate-limit waits and repo switches only when they exist", () => {
  const html = renderReport(
    buildNightJson(mk([
      ["10:00:00", "system", "run_start", undefined, { target: "a" }],
      ["10:00:01", "scout", "queue_entry", "f", { decision: "queued" }],
      ["10:00:02", "surgeon", "tirion_call", "f"],
      ["10:05:00", "system", "limit_pause", undefined, { waitSec: 120 }],
      ["10:10:00", "system", "run_start", undefined, { target: "b" }],
      ["10:20:00", "system", "supervisor_restart"],
      ["10:25:00", "court", "court_verdict", "f", { outcome: "ready", failedChecks: [] }],
    ]), META),
    TEMPLATE,
  );
  assert.ok(html.includes("Interrupted → resumed") && html.includes("Rate-limit wait") && html.includes("Repo switch"));
  assert.ok(html.includes("bar-gap") && html.includes("bar-wait") && html.includes("bar-switch"));
  assert.ok(html.includes("1 interruption and 1 rate-limit wait (2m 0s)."));
  assert.ok(html.includes("1 · f"));
  assert.ok(html.includes("<b>1</b><span>interruption</span>") && html.includes("1 interruption, recovered automatically"));
});

test("a held or failed flag with a PR shows it linked with its recorded state; without one it keeps the old words", () => {
  const url = "https://github.com/o/r/pull/7";
  const link = `<a href="${url}">#7</a>`;
  const build = (report?: unknown, opened = true, end = "court_verdict") => {
    const specs: Spec[] = [
      ["10:00:00", "system", "run_start", undefined, { target: "a" }],
      ["10:00:01", "surgeon", "tirion_call", "f"],
    ];
    if (opened) specs.push(["10:01:00", "court", "pr_opened", "f", { prNumber: 7, prUrl: url }]);
    specs.push(["10:02:00", "court", end, "f", end === "court_verdict" ? { outcome: "held", attempt: 1, reason: "build broke" } : { error: "build broke" }]);
    if (report !== undefined) specs.push(["10:03:00", "nightEditor", "report", "f", report]);
    return buildNightJson(mk(specs), META);
  };

  for (const [report, closed, state] of [
    [{ outcome: "held", prUrl: url, closed: true }, true, "closed by Sundown (branch kept)"],
    [{ outcome: "held", prUrl: url, closed: false }, false, "still open, not ready to merge"],
    [{ outcome: "held", prUrl: url }, null, "state not recorded"],
    [undefined, null, "state not recorded"],
  ] as const) {
    const night = build(report);
    assert.equal(night.flags[0]!.prClosed, closed);
    const view = buildView(night).flags[0]!;
    assert.equal(view.summary, `Pull request #7, ${state}. The build fails when the flag is removed.`);
    assert.deepEqual(view.rows[0]!.parts.slice(0, 2).map((p) => [p.text, p.href]), [["#7", url], [`, ${state}`, ""]]);
    assert.deepEqual([view.pr.text, view.pr.href], ["#7", url]);
    const html = renderReport(night, TEMPLATE);
    assert.ok(html.includes(link) && !html.includes("No pull request opened") && !html.includes("None opened"));
  }

  const failed = build(undefined, true, "step_failed");
  assert.equal(failed.flags[0]!.outcome, "failed");
  assert.match(buildView(failed).flags[0]!.summary, /^Pull request #7, state not recorded\. The flag failed\. /);

  const none = buildView(build(undefined, false)).flags[0]!;
  assert.equal(none.summary, "No pull request opened. The build fails when the flag is removed.");
  assert.deepEqual(none.rows[0]!.parts.map((p) => p.text), ["None opened"]);
  assert.equal(none.pr.text, "none");
});

test("prClosed comes from the last report of that repo's flag", () => {
  const night = buildNightJson(mk([
    ["10:00:00", "system", "run_start", undefined, { target: "a" }],
    ["10:00:01", "surgeon", "tirion_call", "f"],
    ["10:00:30", "court", "court_verdict", "f", { outcome: "held", attempt: 1 }],
    ["10:01:00", "nightEditor", "report", "f", { outcome: "held", closed: false }],
    ["10:02:00", "nightEditor", "report", "f", { outcome: "held", closed: true }],
    ["10:10:00", "system", "run_start", undefined, { target: "b" }],
    ["10:10:01", "surgeon", "tirion_call", "f"],
    ["10:10:30", "court", "court_verdict", "f", { outcome: "held", attempt: 1 }],
    ["10:11:00", "nightEditor", "report", "f", { outcome: "held", closed: false }],
  ]), META);
  assert.deepEqual(night.flags.map((f) => [f.repo, f.prClosed]), [["a", true], ["b", false]]);
});

test("data is escaped and only https links become links", () => {
  const night = trial();
  night.flags[0]!.flag = "<b>x</b>";
  night.flags[0]!.prUrl = "javascript:alert(1)";
  night.links.rawLog = "javascript:alert(2)";
  const html = renderReport(night, TEMPLATE);
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;") && !html.includes("<b>x</b>"));
  assert.ok(!html.includes('href="javascript:'));
});

test("each night-end reason shows its words and a missing one shows Not recorded", () => {
  const words: Record<string, string> = {
    repos_exhausted: "All flags are finished",
    end_time: "Work was left, but no new flag could finish before the end time",
    budget: "The budget cap was reached",
    limit_exhausted: "The usage limit ran out and did not clear",
    error: "The run stopped on an error",
    stopped: "The run was stopped",
  };
  for (const [reason, text] of Object.entries(words)) {
    const n = trial();
    n.run.endReason = reason;
    assert.ok(renderReport(n, TEMPLATE).includes(text), reason);
  }
  const none = trial();
  none.run.endReason = null;
  assert.ok(renderReport(none, TEMPLATE).includes("Not recorded"));
});

test("run details list the fixed labels in order", () => {
  const html = renderReport(trial(), TEMPLATE);
  const labels = ["Flags queued", "Left in queue", "Tirion calls", "Court send-backs", "Interruptions", "Rate-limit pauses", "Cost", "Why the run ended"];
  const at = labels.map((l) => html.indexOf(`<div class="lbl">${l}</div>`));
  assert.ok(at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1]!)));
  assert.ok(html.includes("0 (0s)") && html.includes("Not tracked"));
  assert.equal(hms(1929), "32m 9s");
});

test("template is self-contained: no http://, scripts or external src/href", () => {
  assert.ok(!TEMPLATE.includes("http://"));
  assert.ok(!/<script/i.test(TEMPLATE));
  assert.ok(!/https:\/\//.test(TEMPLATE));
  assert.ok(!/@import|url\(/i.test(TEMPLATE));
  for (const m of TEMPLATE.matchAll(/\b(?:src|href)="([^"]*)"/g)) assert.match(m[1]!, /^\{\{[\w.]+\}\}$/);
});

const URL_ = "https://reports.example/n/";

/** A night of 10 minutes with the given number of flags per outcome. */
function slackNight(ready: number, held = 0, failed = 0, finished = true): NightJson {
  const specs: Spec[] = [["10:00:00", "system", "run_start", undefined, { target: "r" }]];
  for (let i = 1; i <= ready; i++) specs.push(["10:01:00", "court", "court_verdict", `ready${i}`, { outcome: "ready" }]);
  for (let i = 1; i <= held; i++) specs.push(["10:02:00", "court", "court_verdict", `held${i}`, { outcome: "held" }]);
  for (let i = 1; i <= failed; i++) specs.push(["10:03:00", "system", "step_failed", `failed${i}`, { error: "boom" }]);
  specs.push(["10:10:00", "system", finished ? "run_summary" : "limit_pause"]);
  return buildNightJson(mk(specs), META);
}

test("renderSlack writes the headline, totals, ready PRs, counts and report link", () => {
  assert.equal(renderSlack(trial(), URL_), [
    "Sundown nightly report 2026-12-19: 1 PR ready",
    "2 flags worked on in 32m 9s",
    "",
    "Ready for review:",
    "- grafana-go / readyFlag: https://github.com/o/r/pull/7",
    "",
    "1 flag held for a decision, 4 skipped by Scout",
    "",
    `Full report: ${URL_}`,
    "",
  ].join("\n"));
});

test("renderSlack adds the end-reason sentence only when the reason is known", () => {
  const night = slackNight(1);
  night.run.endReason = "repos_exhausted";
  assert.equal(renderSlack(night, URL_).split("\n")[2], "All flags are finished");
  night.run.endReason = "something_else";
  assert.ok(!renderSlack(night, URL_).includes("something_else"));
});

test("renderSlack puts the totals directly under the headline", () => {
  assert.deepEqual(renderSlack(slackNight(1), URL_).split("\n").slice(0, 2), ["Sundown nightly report 2026-12-19: 1 PR ready", "1 flag worked on in 10m 0s"]);
});

test("the Morning Report says when tests could not be run", () => {
  const report = (reason: string) => renderReport(buildNightJson(mk([["10:00:00", "court", "court_verdict", "h", { outcome: "held", reason }]]), META), TEMPLATE);
  const notRun = report(SETUP_FAILED_REASON);
  assert.ok(notRun.includes("Tests could not be run") && !notRun.includes("Tests fail when the flag is removed"));
  const ran = report(`${SETUP_FAILED_REASON}\n--- FAIL: TestX (0.00s)`);
  assert.ok(ran.includes("Tests fail when the flag is removed") && !ran.includes("Tests could not be run"));
});

test("renderSlack uses singular and plural forms", () => {
  const one = slackNight(1);
  one.tiles.interruptions = 1;
  const single = renderSlack(one, URL_);
  assert.ok(single.includes(": 1 PR ready\n") && single.includes("\n1 flag worked on in 10m 0s, recovered from 1 crash\n"));
  const many = slackNight(2, 2, 1);
  many.tiles.interruptions = 2;
  const plural = renderSlack(many, URL_);
  assert.ok(plural.includes(": 2 PRs ready\n") && plural.includes("\n5 flags worked on in 10m 0s, recovered from 2 crashes\n"));
  assert.ok(plural.includes("\n2 flags held for a decision, 1 failed\n"));
  assert.ok(!plural.includes("held1") && !plural.includes("Recommended actions") && !plural.includes("Held:"));
});

test("renderSlack says when nothing is ready and omits zero parts", () => {
  const text = renderSlack(slackNight(0, 1), URL_);
  assert.ok(text.includes(": nothing ready for review\n"));
  assert.ok(text.includes("\n1 flag worked on in 10m 0s\n\n1 flag held for a decision\n\nFull report:"));
  assert.ok(!text.includes("crash") && !text.includes("Ready for review:") && !text.includes("failed") && !text.includes("skipped"));
});

test("renderSlack leaves out the counts line when every count is zero", () => {
  assert.equal(
    renderSlack(slackNight(1), URL_),
    `Sundown nightly report 2026-12-19: 1 PR ready\n1 flag worked on in 10m 0s\n\nReady for review:\n- r / ready1: no PR link logged\n\nFull report: ${URL_}\n`,
  );
});

test("renderSlack marks a stopped night", () => {
  assert.ok(renderSlack(slackNight(0, 0, 0, false), URL_).includes(": night stopped early, nothing ready\n"));
  assert.ok(renderSlack(slackNight(1, 0, 0, false), URL_).includes(": night stopped early, 1 PR ready\n"));
  assert.ok(renderSlack(slackNight(2, 0, 0, false), URL_).includes(": night stopped early, 2 PRs ready\n"));
});

test("renderSlack caps the ready list at five", () => {
  const text = renderSlack(slackNight(7), URL_);
  assert.ok(text.includes("- r / ready5:") && !text.includes("- r / ready6:"));
  assert.ok(text.includes("\nand 2 more, see the report\n"));
});

test("a rehearsal plug-pull reads as one crash in Slack and one interruption in the report", () => {
  const night = buildNightJson(mk(rehearsalSpecs()), META);
  assert.equal(night.tiles.interruptions, 1);
  assert.equal(night.gaps.length, 1);
  assert.ok(renderSlack(night, URL_).includes("recovered from 1 crash\n"));
  const html = renderReport(night, TEMPLATE);
  assert.ok(html.includes("<b>1</b><span>interruption</span>") && html.includes("1 interruption, recovered automatically"));
  assert.ok(!html.includes("2 interruption"));
});

test("renderIndex lists newest first, escapes, and uses status pills", () => {
  const html = renderIndex([
    { date: "2026-12-18", status: "completed", ready: 1, held: 0, href: "2026-12-18/index.html" },
    { date: "2026-12-19", status: "stopped", ready: 0, held: 2, href: "javascript:x" },
    { date: "<i>", status: "completed", ready: 0, held: 0, href: "a.html" },
  ]);
  assert.ok(html.indexOf("2026-12-19") < html.indexOf("2026-12-18"));
  assert.ok(html.includes('<a href="2026-12-18/index.html">'));
  assert.ok(!html.includes("javascript:"));
  assert.ok(html.includes("&lt;i&gt;") && html.includes('class="pill stopped"'));
  assert.ok(!html.includes("<script"));
  assert.ok(renderIndex([]).includes("No nights recorded"));
});
