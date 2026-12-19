import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LogEvent } from "../types.ts";
import { buildFacts } from "./facts.ts";
import type { LogLine } from "./facts.ts";
import { renderDashboard, markdownToHtml } from "./dashboard.ts";
import { renderMarkdown } from "./report.ts";
import { runEditor } from "../cli/editor.ts";

type Spec = [agent: LogEvent["agent"], event: string, flag?: string, data?: unknown, costUsd?: number];

const BAD = "<script>alert(1)</script>";
const SPECS: Spec[] = [
  ["scout", "queue_entry", "a", { decision: "queued" }], // 1
  ["scout", "queue_entry", "b", { decision: "queued" }], // 2
  ["scout", "queue_entry", BAD, { decision: "queued" }], // 3
  ["surgeon", "step_done", "a", { tirionSessionId: "s1", linesRemoved: 10, linesAdded: 2, filesChanged: ["x"] }, 0.5], // 4
  ["court", "pr_opened", "a", { prNumber: 1, prUrl: "https://example.test/pr/1" }], // 5
  ["court", "court_verdict", "a", { outcome: "ready" }], // 6
  ["system", "flag_held", "b", { step: "court", reason: "build infra down" }], // 7
  ["system", "resume", undefined, { skipped: ["scout", "<b>x</b>"], resumedAt: "surgeon" }], // 8
  ["system", "step_failed", BAD, { step: "surgeon", error: "boom" }], // 9
];

const events: LogEvent[] = SPECS.map(([agent, event, flag, data, costUsd], i) => ({
  ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 10)).toISOString(),
  runId: "r1",
  agent,
  event,
  ...(flag ? { flag } : {}),
  ...(data !== undefined ? { data } : {}),
  ...(costUsd !== undefined ? { costUsd } : {}),
}));
const lines: LogLine[] = events.map((event, i) => ({ event, line: i + 1 }));
const facts = buildFacts(lines);

test("one timeline segment per flag, plus a restart gap listing skipped steps", () => {
  const html = renderDashboard(facts, undefined, { log: lines });
  assert.equal(facts.flags.length, 3);
  assert.equal((html.match(/data-seg="/g) ?? []).length, 3);
  for (const o of ["ready", "held", "failed"]) assert.match(html, new RegExp(`data-outcome="${o}"`));
  assert.equal((html.match(/data-restart="/g) ?? []).length, 1);
  assert.match(html, /skipped: scout, &lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, /\u2714 ready/);
  assert.doesNotMatch(html, /https?:\/\/(?!example\.test)/); // no external requests
});

test("dashboard renders the Who did what table and the SonarQube headline", () => {
  const html = renderDashboard(facts, undefined, { log: lines });
  assert.match(html, /<h3>Who did what<\/h3>/);
  assert.match(html, /<table>[\s\S]*<th>flag<\/th>[\s\S]*<\/table>/);
  assert.match(html, /SonarQube caught 0 issues/);
  assert.doesNotMatch(html, /<td>---/);
});

test("flag names are escaped", () => {
  const html = renderDashboard(facts, undefined, { log: lines });
  assert.ok(!html.includes(BAD));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal((html.match(/<script>/g) ?? []).length, 1); // only our own inline script
});

test("non-https PR urls are not linked", () => {
  const html = markdownToHtml("- PR http://evil.test/x and https://ok.test/y.", new Set());
  assert.ok(!html.includes('href="http://'));
  assert.match(html, /href="https:\/\/ok\.test\/y"/);
});

test("every anchor resolves to a log line id", () => {
  const html = renderDashboard(facts, undefined, { log: lines });
  const hrefs = [...html.matchAll(/href="#(L\d+)"/g)].map((m) => m[1]!);
  assert.ok(hrefs.length > 3);
  for (const h of hrefs) assert.ok(html.includes(`id="${h}"`), `missing ${h}`);
  assert.ok(html.includes("<details"));
  assert.ok(renderMarkdown(facts).includes("[log L"));
});

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "editor-dash-"));
  mkdirSync(join(dir, "runs", "2026-01-01"), { recursive: true });
  writeFileSync(join(dir, "runs", "2026-01-01", "r1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return dir;
}

test("CLI writes the md, html and index files", () => {
  const dir = fixtureDir();
  try {
    const r = spawnSync(process.execPath, [resolve("src/cli/editor.ts"), "--log", "runs/2026-01-01/r1.jsonl", "--out", "report"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    assert.equal(out.ok, true);
    assert.equal(out.files.length, 3);
    assert.deepEqual(readdirSync(join(dir, "report")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["2026-01-01.html", "2026-01-01.md", "index.html"]);
    assert.match(readFileSync(join(dir, "report", "index.html"), "utf8"), /href="2026-01-01\.html"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI exits 1 and writes nothing when the claim check fails", () => {
  const dir = fixtureDir();
  try {
    const res = runEditor({ log: "runs/2026-01-01/r1.jsonl", out: "report", cwd: dir }, undefined, {
      render: () => ({ markdown: "x", cut: [], check: { ok: false, unmatched: ["99"] } }),
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.unmatched, ["99"]);
    assert.ok(!existsSync(join(dir, "report")));
    assert.throws(() => runEditor({ log: "runs/2026-01-01/r1.jsonl", out: "../outside", cwd: dir }), /escapes base/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
