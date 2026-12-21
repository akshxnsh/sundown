import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trialNightSpecs } from "../report/testLog.ts";
import { runReport } from "./report.ts";

const events = trialNightSpecs().map(([time, agent, event, flag, data]) => ({
  ts: `2026-12-19T${time}Z`,
  runId: "run-aaaa-1",
  agent,
  event,
  ...(flag ? { flag } : {}),
  ...(data !== undefined ? { data } : {}),
}));

function setup(): { cwd: string; day: string } {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-report-"));
  const day = join(cwd, "runs", "2026-12-19");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "run-aaaa-1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  mkdirSync(join(cwd, "runs", "2026-12-18"), { recursive: true });
  writeFileSync(join(cwd, "runs", "2026-12-18", "night.json"), JSON.stringify({ date: "2026-12-18", status: "completed", tiles: { prsReady: 2, held: 0 } }));
  writeFileSync(join(cwd, "sundown.targets.yml"), "targets: []\n");
  return { cwd, day };
}

test("report CLI writes night.json, index.html, slack.txt and runs/index.html", () => {
  const { cwd, day } = setup();
  try {
    const r = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", out: "runs/2026-12-19", reportUrl: "https://reports.example/2026-12-19/", cwd, commit: () => "abc1234" });
    assert.equal(r.ok, true);
    assert.equal(r.files.length, 4);
    for (const f of r.files) assert.ok(existsSync(f), f);

    const night = JSON.parse(readFileSync(join(day, "night.json"), "utf8"));
    assert.equal(night.date, "2026-12-19");
    assert.equal(night.status, "completed_with_issues");
    assert.equal(night.flags[0].prUrl, "https://github.com/o/r/pull/7");
    assert.equal(night.links.version, "abc1234");
    assert.equal(night.links.config, "sundown.targets.yml");
    assert.equal(night.links.rawLog, "run-aaaa-1.jsonl");
    const html = readFileSync(join(day, "index.html"), "utf8");
    assert.ok(html.includes("Sundown Morning Report") && html.includes("Version: abc1234") && html.includes('href="run-aaaa-1.jsonl#L'));
    const slack = readFileSync(join(day, "slack.txt"), "utf8");
    assert.ok(slack.includes("https://reports.example/2026-12-19/#flag-usesessionstorageforredirection"));
    const idx = readFileSync(join(cwd, "runs", "index.html"), "utf8");
    assert.ok(idx.includes("2026-12-18/index.html") && idx.includes("2026-12-19/index.html"));
    assert.ok(idx.indexOf("2026-12-19") < idx.indexOf("2026-12-18"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("report CLI records a missing git commit as not recorded", () => {
  const { cwd, day } = setup();
  try {
    assert.equal(runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", cwd, commit: () => null }).ok, true);
    assert.equal(JSON.parse(readFileSync(join(day, "night.json"), "utf8")).links.version, "not recorded");
    assert.ok(readFileSync(join(day, "index.html"), "utf8").includes("Version: not recorded"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("report CLI rejects a missing log without writing", () => {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-report-"));
  try {
    const r = runReport({ log: "runs/2026-12-19/none.jsonl", cwd });
    assert.equal(r.ok, false);
    assert.deepEqual(r.files, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
