// Fake Tirion for tests. Env: FAKE_CALLS (file; one args JSON per line),
// FAKE_FAIL_FIRST=1 + FAKE_STATE (file; first non-resume call fails).
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_CALLS) appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + "\n");
const ri = args.indexOf("--resume");
const resumeId = ri >= 0 ? args[ri + 1] : undefined;
const sid = resumeId ?? "sess_fake123";

console.log(JSON.stringify({ type: "stream_header", data: { session_id: sid } }));
console.log(JSON.stringify({ type: "tool_call", data: { name: "noop" } }));

if (process.env.FAKE_FAIL_FIRST === "1" && !resumeId && process.env.FAKE_STATE && !existsSync(process.env.FAKE_STATE)) {
  writeFileSync(process.env.FAKE_STATE, "failed once");
  process.exit(1); // stream dropped: no final text
}
console.log(JSON.stringify({ type: "assistant_message", data: { text: "all done" } }));
