// CLI: `node run.mjs start` (fresh run) | `node run.mjs resume` (from last checkpoint).
import { rmSync } from "node:fs";
import { RUN, SCRATCH, RUN_ID, workflow, makeRunner, loadCheckpoint } from "./workflow.mjs";

const log = (...a) => console.log(new Date().toISOString(), ...a);
const mode = process.argv[2];
const runner = makeRunner();
let out;
if (mode === "start") {
  rmSync(RUN, { recursive: true, force: true });
  rmSync(SCRATCH, { recursive: true, force: true });
  log("start run", RUN_ID);
  out = await runner.run(workflow, { input: { runId: RUN_ID } });
} else if (mode === "resume") {
  const checkpoint = loadCheckpoint();
  const done = new Set(checkpoint.completedNodeIds);
  for (const s of workflow.nodes.map((n) => n.id)) {
    if (s === "input" || s === "final") continue;
    log(done.has(s) ? `skip ${s} (already done)` : `resume ${s}`);
  }
  out = await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint, runId: RUN_ID });
} else {
  console.error("usage: node run.mjs start|resume");
  process.exit(2);
}
log("run", out.status, JSON.stringify(out.output));
process.exit(out.status === "succeeded" ? 0 : 1);
