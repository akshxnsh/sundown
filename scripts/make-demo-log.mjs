// Writes a deterministic demo night log to runs/<name>/demo-night.jsonl (<name> may be given as argv[2]; default "demo").
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve, relative, isAbsolute } from "node:path";

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const nameMatch = NAME_RE.exec(process.argv[2] ?? "demo");
if (!nameMatch || nameMatch[0] === ".." || nameMatch[0] === ".") {
  console.error("invalid output directory name");
  process.exit(1);
}
const runsRoot = resolve("runs");
const outDir = resolve(runsRoot, basename(nameMatch[0]));
const rel = relative(runsRoot, outDir);
if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
  console.error("output directory escapes runs");
  process.exit(1);
}
const out = join(outDir, "demo-night.jsonl");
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
  ev(5, "demo-flag", "surgeon", "step_result", {
    tirionSessionId: "demo-session",
    filesChanged: ["src/demo.ts"],
    linesRemoved: 10,
    linesAdded: 2,
  }, 0.25),
  ev(12, "demo-flag", "court", "court_verdict", { outcome: "ready", attempt: 1 }),
  ev(13, "demo-flag", "court", "pr_opened", { prUrl: "https://example.invalid/demo/pull/1" }),
];

mkdirSync(outDir, { recursive: true });
writeFileSync(out, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
console.log(out);
