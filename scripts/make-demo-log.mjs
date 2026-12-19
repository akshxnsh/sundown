// Writes a deterministic demo night log to fixtures/demo-night.jsonl (path may be given as argv[2]).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const out = resolve(process.argv[2] ?? "fixtures/demo-night.jsonl");
const runId = "demo-run";
const ev = (min, flag, agent, event, data, costUsd) => ({
  ts: new Date(Date.UTC(2026, 0, 1, 1, min, 0)).toISOString(),
  runId,
  ...(flag ? { flag } : {}),
  agent,
  event,
  ...(data ? { data } : {}),
  ...(costUsd !== undefined ? { costUsd } : {}),
});

const events = [
  ev(0, "demo-flag", "scout", "queue_entry", { decision: "queued" }),
  ev(5, "demo-flag", "surgeon", "step_done", {
    tirionSessionId: "demo-session",
    filesChanged: ["src/demo.ts"],
    linesRemoved: 10,
    linesAdded: 2,
  }, 0.25),
  ev(12, "demo-flag", "court", "court_verdict", { outcome: "ready", attempt: 1 }),
  ev(13, "demo-flag", "court", "pr_opened", { prUrl: "https://example.invalid/demo/pull/1" }),
];

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
console.log(out);
