import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReport } from "./report.ts";

const events = [
  { ts: "2026-12-19T10:00:00Z", runId: "run-aaaa-1", agent: "system", event: "run_start", data: { target: "repo-a" } },
  { ts: "2026-12-19T10:01:00Z", runId: "run-aaaa-1", agent: "surgeon", event: "step_done", flag: "alpha", data: { linesRemoved: 5, filesChanged: ["a"] } },
  { ts: "2026-12-19T10:02:00Z", runId: "run-aaaa-1", agent: "court", event: "pr_opened", flag: "alpha", data: { prUrl: "https://github.com/o/r/pull/1" } },
  { ts: "2026-12-19T10:03:00Z", runId: "run-aaaa-1", agent: "court", event: "court_verdict", flag: "alpha", data: { outcome: "ready", attempt: 1, failedChecks: [] } },
  { ts: "2026-12-19T10:04:00Z", runId: "run-aaaa-1", agent: "system", event: "run_summary", data: {} },
];

test("report CLI writes night.json, index.html, slack.txt and runs/index.html", () => {
  const cwd = mkdtempSync(join(tmpdir(), "sundown-report-"));
  try {
    const day = join(cwd, "runs", "2026-12-19");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "run-aaaa-1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const crew = join(cwd, "runs", "crew", "run-aaaa-1");
    mkdirSync(crew, { recursive: true });
    writeFileSync(join(crew, "lessons.jsonl"), JSON.stringify({ flag: "alpha", check: "build", text: "build first" }) + "\n{torn\n");
    // an older night already in runs/
    mkdirSync(join(cwd, "runs", "2026-12-18"), { recursive: true });
    writeFileSync(join(cwd, "runs", "2026-12-18", "night.json"), JSON.stringify({ date: "2026-12-18", status: "completed", tiles: { prsReady: 2, held: 0 } }));

    const r = runReport({ log: "runs/2026-12-19/run-aaaa-1.jsonl", out: "runs/2026-12-19", reportUrl: "https://reports.example/2026-12-19/", cwd });
    assert.equal(r.ok, true);
    assert.equal(r.files.length, 4);
    for (const f of r.files) assert.ok(existsSync(f), f);

    const night = JSON.parse(readFileSync(join(day, "night.json"), "utf8"));
    assert.equal(night.date, "2026-12-19");
    assert.equal(night.status, "completed");
    assert.equal(night.ready[0].prUrl, "https://github.com/o/r/pull/1");
    assert.deepEqual(night.knowledge, [{ text: "build first", scope: "repo", repo: "repo-a" }]);
    assert.ok(readFileSync(join(day, "index.html"), "utf8").includes("Sundown · Nightly Report"));
    assert.ok(readFileSync(join(day, "slack.txt"), "utf8").includes("https://reports.example/2026-12-19/"));
    const idx = readFileSync(join(cwd, "runs", "index.html"), "utf8");
    assert.ok(idx.includes("2026-12-18/index.html") && idx.includes("2026-12-19/index.html"));
    assert.ok(idx.indexOf("2026-12-19") < idx.indexOf("2026-12-18"));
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
