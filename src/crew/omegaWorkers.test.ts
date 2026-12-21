import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileSubagentSessionStore } from "@future-agi/omega-core";
import { configureOmegaWorkers, runSupervisedCommand } from "./omegaWorkers.ts";
import { omegaContext } from "./omegaContext.ts";

const fake = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "fake-tirion.mjs");

function run(extra: { args?: string[]; timeoutMs?: number; role?: string; script?: string } = {}) {
  const chunks: string[] = [];
  const p = runSupervisedCommand({
    role: extra.role ?? "surgeon",
    command: process.execPath,
    args: extra.args ?? [extra.script ?? fake],
    cwd: tmpdir(),
    task: "do it",
    timeoutMs: extra.timeoutMs ?? 30_000,
    onStdoutChunk: (c) => chunks.push(c),
  });
  return { p, chunks };
}

function fresh(): string {
  const omegaDir = mkdtempSync(join(tmpdir(), "omega-workers-"));
  process.env.OMEGA_STORE_ENCRYPTION = "off";
  configureOmegaWorkers({ enabled: true, omegaDir });
  return omegaDir;
}

test("a supervised run succeeds and streams stdout", async () => {
  fresh();
  const { p, chunks } = run();
  const res = await p;
  assert.equal(res.status, "succeeded");
  assert.equal(res.exitCode, 0);
  assert.match(chunks.join(""), /stream_header/);
  configureOmegaWorkers({ enabled: false });
});

test("the session is stored per flag with parent lineage", async () => {
  const dir = fresh();
  await omegaContext.run({ flag: "f1", nodeId: "surgeon", role: "surgeon", nightRunId: "n1" }, () => run().p);
  const list = await new FileSubagentSessionStore(join(dir, "sessions", "f1.json")).list();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.profileId, "tirion-surgeon");
  assert.equal(list[0]!.runtime, "code-agent");
  assert.equal(list[0]!.parent?.agentId, "surgeon");
  assert.equal(list[0]!.parent?.workflowNodeId, "surgeon");
  assert.equal(list[0]!.parent?.runId, "n1");
  configureOmegaWorkers({ enabled: false });
});

test("stored stdout is trimmed to 65536 characters", async () => {
  const dir = fresh();
  const script = join(mkdtempSync(join(tmpdir(), "omega-big-")), "big.mjs");
  writeFileSync(script, 'for (let i = 0; i < 10; i++) process.stdout.write("x".repeat(19999) + "\\n");\n');
  await omegaContext.run({ flag: "big" }, () => run({ script }).p);
  const list = await new FileSubagentSessionStore(join(dir, "sessions", "big.json")).list();
  assert.equal(list.length, 1);
  assert.ok(list[0]!.result!.stdout.length <= 65536);
  configureOmegaWorkers({ enabled: false });
});

test("a run past its timeout is timed_out", async () => {
  fresh();
  process.env.FAKE_DELAY_MS = "60000";
  const t0 = Date.now();
  try {
    const res = await run({ timeoutMs: 1500 }).p;
    assert.equal(res.status, "timed_out");
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    delete process.env.FAKE_DELAY_MS;
    configureOmegaWorkers({ enabled: false });
  }
});

test("a call outside any context stores into _night.json and writes the live file", async () => {
  const dir = fresh();
  await run({ role: "scout" }).p;
  assert.ok(existsSync(join(dir, "sessions", "_night.json")));
  const live = JSON.parse(readFileSync(join(dir, "live-tirion.json"), "utf8")) as { ended?: boolean; role?: string };
  assert.equal(live.ended, true);
  assert.equal(live.role, "scout");
  configureOmegaWorkers({ enabled: false });
});
