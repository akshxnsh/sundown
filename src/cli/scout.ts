// Scout CLI: node src/cli/scout.ts --target <name> [--limit N] [--targets-file f]
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRunLog } from "../log.ts";
import { loadTargets } from "../targets/config.ts";
import { resolveInside, workspaceRoot } from "../validate.ts";
import { runScout } from "../scout/scout.ts";

const TARGET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { target: { type: "string" }, limit: { type: "string" }, "targets-file": { type: "string" } },
    allowPositionals: false,
    strict: true,
  });
  if (!values.target) throw new Error("missing required --target");
  const tm = TARGET_KEY_RE.exec(values.target);
  if (!tm) throw new Error(`invalid --target ${JSON.stringify(values.target)}`);
  let limit: number | undefined;
  if (values.limit !== undefined) {
    if (!/^[1-9]\d{0,5}$/.test(values.limit)) throw new Error(`invalid --limit ${JSON.stringify(values.limit)}`);
    limit = Number(values.limit);
  }
  const targets = loadTargets(resolveInside(workspaceRoot(), values["targets-file"] ?? "sundown.targets.yml"), workspaceRoot());
  const day = new Date().toISOString().slice(0, 10);
  const runId = `scout-${tm[0]}-${Date.now()}`;
  const log = createRunLog(resolve("runs", day, `${runId}.jsonl`), runId);
  const entries = await runScout({ targetName: tm[0], targets, ...(limit !== undefined ? { limit } : {}), log });
  console.log(JSON.stringify({
    target: tm[0],
    queued: entries.filter((e) => e.decision === "queued").length,
    held: entries.filter((e) => e.decision === "held").length,
  }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    },
  );
}
