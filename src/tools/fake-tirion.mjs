// Fake Tirion for tests, emitting the real jsonl event sequence. Env: FAKE_CALLS (file; one args JSON per line),
// FAKE_FAIL_FIRST=1 + FAKE_STATE (file; first non-resume call exits 1 mid-stream),
// FAKE_OUTCOME_FAIL_FIRST=1 + FAKE_STATE (first non-resume call exits 0 with run_outcome failed),
// FAKE_LIMIT=1 (+ optional FAKE_LIMIT_MSG: stderr text; prints a usage-limit message and exits 1 before any edit),
// FAKE_SPLIT=1 (text, tool event, then more text: only the last run is the final text).
// FAKE_DELAY_MS=n (stay busy n ms after `started`, so a test can kill the process), FAKE_EDIT_FILE=name (file in cwd rewritten on completion).
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_CALLS) appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + "\n");
const ri = args.indexOf("--resume");
const resumeId = ri >= 0 ? args[ri + 1] : undefined;
const sid = resumeId ?? "sess_fake123";
const emit = (o) => console.log(JSON.stringify(o));
const delta = (s) => emit({ type: "text_delta", data: s, ts_unix_ms: Date.now() });

emit({ type: "stream_header", data: { session_id: sid } });
emit({ type: "accepted" });
emit({ type: "pricing_status" });
emit({ type: "started" });

const firstCall = !resumeId && process.env.FAKE_STATE && !existsSync(process.env.FAKE_STATE);
if (process.env.FAKE_FAIL_FIRST === "1" && firstCall) {
  writeFileSync(process.env.FAKE_STATE, "failed once");
  process.exit(1); // stream dropped: no run_outcome
}

if (process.env.FAKE_LIMIT === "1") {
  console.error(process.env.FAKE_LIMIT_MSG ?? "You've hit your limit · resets 3pm");
  process.exit(1);
}

if (process.env.FAKE_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS)));
if (process.env.FAKE_EDIT_FILE) writeFileSync(join(process.cwd(), basename(process.env.FAKE_EDIT_FILE)), "flag removed\n");

if (process.env.FAKE_SPLIT === "1") {
  delta("early ");
  delta("chatter");
  emit({ type: "tool_call", data: { name: "noop" } });
  emit({ type: "tool_result", data: {} });
}
delta("all ");
delta("done ");
emit({ type: "completed" });
emit({ type: "session_usage" });

let status = "completed";
if (process.env.FAKE_OUTCOME_FAIL_FIRST === "1" && firstCall) {
  writeFileSync(process.env.FAKE_STATE, "failed once");
  status = "failed";
}
emit({ type: "run_outcome", data: { outcome: { status } } });
