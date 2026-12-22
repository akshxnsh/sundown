import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonlParser, parseResetAt, runTirion } from "./tirion.ts";
import { createRunLog } from "../log.ts";
import { configureOmegaWorkers } from "../crew/omegaWorkers.ts";
import { stepStorage } from "../crew/stepAbort.ts";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-tirion.mjs");

function setup(failFirst: boolean, extra: Record<string, string> = {}) {
  delete process.env.FAKE_OUTCOME_FAIL_FIRST;
  delete process.env.FAKE_SPLIT;
  delete process.env.FAKE_LIMIT;
  delete process.env.FAKE_LIMIT_MSG;
  Object.assign(process.env, extra);
  const dir = mkdtempSync(join(tmpdir(), "fake-tirion-test-"));
  process.env.FAKE_CALLS = join(dir, "calls.jsonl");
  process.env.FAKE_STATE = join(dir, "state");
  if (failFirst) process.env.FAKE_FAIL_FIRST = "1";
  else delete process.env.FAKE_FAIL_FIRST;
  const calls = () =>
    readFileSync(process.env.FAKE_CALLS!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  return { dir, calls };
}

const base = { bin: process.execPath, binArgs: [fake], cwd: tmpdir() };

test("success path returns ok, session id, and calls onSessionId", async () => {
  const { calls } = setup(false);
  const seen: string[] = [];
  const res = await runTirion({ ...base, prompt: "do it", onSessionId: (id) => seen.push(id) });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.sessionId, "sess_fake123");
  assert.equal(res.finalText, "all done");
  assert.deepEqual(seen, ["sess_fake123"]);
  assert.equal(calls().length, 1);
});

test("failure then retry with --resume", async () => {
  const { calls } = setup(true);
  const res = await runTirion({ ...base, prompt: "do it" });
  assert.equal(res.attempts, 2);
  assert.equal(res.ok, true);
  assert.equal(res.finalText, "all done");
  const c = calls();
  assert.equal(c.length, 2);
  assert.ok(!c[0].includes("--resume"));
  const i = c[1].indexOf("--resume");
  assert.ok(i >= 0);
  assert.equal(c[1][i + 1], "sess_fake123");
});

test("only the last contiguous text_delta run is the final text", async () => {
  const { dir } = setup(false);
  const script = join(dir, "split.mjs");
  const events = [
    { type: "stream_header", data: { session_id: "sess_split" } },
    { type: "text_delta", data: "early chatter" },
    { type: "tool_call_started" },
    { type: "text_delta", data: "all done" },
    { type: "run_outcome", data: { outcome: { status: "completed" } } },
  ];
  writeFileSync(script, `process.stdout.write(${JSON.stringify(events.map((e) => JSON.stringify(e) + "\n").join(""))});\n`);
  const res = await runTirion({ ...base, binArgs: [script], prompt: "do it" });
  assert.equal(res.finalText, "all done");
  assert.equal(res.outcomeStatus, "completed");
  assert.equal(res.ok, true);
});

for (const path of ["direct", "worker"] as const) {
  test(`an abort during attempt 1 kills Tirion and its child and never retries (${path})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tirion-abort-"));
    const calls = join(dir, "calls");
    const marker = join(dir, "marker");
    const spawned = join(dir, "spawned");
    const script = join(dir, "tree.mjs");
    const childCode = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 3000)`;
    // Detached on Windows only: it then outlives its parent unless the tree is killed. Elsewhere it stays in the group.
    writeFileSync(script, [
      'import { spawn } from "node:child_process";',
      'import { appendFileSync, writeFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(calls)}, "x");`,
      'console.log(JSON.stringify({ type: "stream_header", data: { session_id: "sess_tree" } }));',
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: "ignore", detached: process.platform === "win32" });`,
      `child.once("spawn", () => writeFileSync(${JSON.stringify(spawned)}, "x"));`,
      "setTimeout(() => {}, 30_000);",
    ].join("\n"));
    if (path === "worker") {
      process.env.OMEGA_STORE_ENCRYPTION = "off";
      configureOmegaWorkers({ enabled: true, omegaDir: join(dir, "omega") });
    }
    try {
      const controller = new AbortController();
      const run = stepStorage.run(controller.signal, () => runTirion({ ...base, binArgs: [script], cwd: dir, prompt: "do it" }));
      const rejected = assert.rejects(run, /step stopped after its time limit/);
      for (let i = 0; i < 200 && !existsSync(spawned); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(spawned), "the fake Tirion started its child");
      controller.abort();
      await rejected;
      await new Promise((r) => setTimeout(r, 4000));
      assert.equal(existsSync(marker), false, "the child was killed");
      assert.equal(readFileSync(calls, "utf8"), "x", "one attempt");
    } finally {
      configureOmegaWorkers({ enabled: false });
    }
  });
}

function finalTextOf(events: { type: string; data?: unknown }[]): string {
  const out = { exitCode: null, finalText: "", stderrTail: "" };
  const parser = createJsonlParser(out, {});
  for (const ev of events) parser.push(JSON.stringify(ev) + "\n");
  parser.end();
  return out.finalText;
}

const delta = (data: string) => ({ type: "text_delta", data });

test("bookkeeping events do not split one reply", () => {
  const text = finalTextOf([delta("{\"a\":"), { type: "pricing_status" }, delta("1,"), { type: "reasoning_delta", data: "hm" }, delta("\"b\":2}")]);
  assert.equal(text, '{"a":1,"b":2}');
});

test("text before a tool call or a new model request is dropped", () => {
  for (const type of ["tool_call_started", "tool_call_completed", "started"]) {
    assert.equal(finalTextOf([delta("earlier"), { type }, delta("final")]), "final", type);
    assert.equal(finalTextOf([delta("last"), { type }]), "last", type);
  }
});

test("run_outcome failed with exit 0 triggers a retry", async () => {
  const { calls } = setup(false, { FAKE_OUTCOME_FAIL_FIRST: "1" });
  const res = await runTirion({ ...base, prompt: "do it" });
  assert.equal(res.attempts, 2);
  assert.equal(res.ok, true);
  assert.equal(res.outcomeStatus, "completed");
  const c = calls();
  assert.equal(c.length, 2);
  assert.ok(c[1].includes("--resume"));
});

test("a usage limit is not retried, is logged, and is reported as limited", async () => {
  const { dir, calls } = setup(false, { FAKE_LIMIT: "1" });
  const log = createRunLog(join(dir, "run.jsonl"), "r1", dir);
  const res = await runTirion({ ...base, prompt: "do it", log });
  assert.equal(res.limited, true);
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 1);
  assert.equal(calls().length, 1);
  assert.match(res.stderrTail, /hit your limit/);
  const ev = log.read().find((e) => e.event === "tirion_limited");
  assert.match(String((ev!.data as any).line), /hit your limit/);
});

test("stderr that is not a limit does not mark the run limited", async () => {
  setup(true);
  const res = await runTirion({ ...base, prompt: "do it" });
  assert.equal(res.limited, false);
});

/** Runs a fake Tirion that succeeds (exit 0, run_outcome completed) with the given reply and stderr. */
function completedRun(reply: string, stderr = "") {
  const { dir } = setup(false);
  const script = join(dir, "reply.mjs");
  const events = [
    { type: "stream_header", data: { session_id: "sess_reply" } },
    { type: "text_delta", data: reply },
    { type: "run_outcome", data: { outcome: { status: "completed" } } },
  ];
  const out = events.map((e) => JSON.stringify(e) + "\n").join("");
  writeFileSync(script, `process.stderr.write(${JSON.stringify(stderr)});\nprocess.stdout.write(${JSON.stringify(out)});\n`);
  return runTirion({ ...base, binArgs: [script], prompt: "do it" });
}

test("a successful reply that only talks about limits is not limited", async () => {
  for (const reply of [
    "removed the ResourceQuota branch",
    "the client returns 429 when the rate limit is hit",
    "removed the retry counter reset 1 helper",
    `You've hit your limit is the message this code matched. ${"x".repeat(300)}`,
  ]) {
    const res = await completedRun(reply);
    assert.equal(res.limited, false, reply);
    assert.equal(res.ok, true, reply);
  }
});

test("stderr is ignored when the run succeeded", async () => {
  const res = await completedRun("all done", "You've hit your limit \u00b7 resets 3pm\n");
  assert.equal(res.limited, false);
  assert.equal(res.ok, true);
});

test("a successful reply that is a Claude limit message is limited", async () => {
  for (const reply of [
    "You've hit your limit \u00b7 resets 3pm",
    "You\u2019ve hit your session limit \u00b7 resets 3pm",
    "You've hit your weekly limit",
    "You've hit your usage limit",
    "Claude usage limit reached. Your limit will reset at 3pm.",
    "5-hour limit reached \u00b7 resets 3pm",
    "Weekly limit reached\nresets 3pm",
  ]) {
    const res = await completedRun(reply);
    assert.equal(res.limited, true, reply);
    assert.equal(res.ok, false, reply);
    assert.equal(res.limitLine, reply.replace("\n", " "), reply);
  }
});

test("parseResetAt reads time-only and dated text, and returns undefined when unsure", () => {
  const now = new Date(2026, 11, 19, 10, 0, 0);
  assert.deepEqual(parseResetAt("You've hit your limit \u00b7 resets 3pm", now), new Date(2026, 11, 19, 15, 0, 0));
  assert.deepEqual(parseResetAt("resets 9:30am", now), new Date(2026, 11, 20, 9, 30, 0));
  assert.deepEqual(parseResetAt("resets Dec 19, 3:00 PM", now), new Date(2026, 11, 19, 15, 0, 0));
  assert.deepEqual(parseResetAt("resets Jan 2, 1:00 AM", now), new Date(2027, 0, 2, 1, 0, 0));
  assert.equal(parseResetAt("usage limit reached", now), undefined);
  assert.equal(parseResetAt("resets 13pm", now), undefined);
});

test("prompt, retry and reply events are written to the run log", async () => {
  const { dir } = setup(true);
  const log = createRunLog(join(dir, "run.jsonl"), "r1", dir);
  await runTirion({ ...base, prompt: "hello there", log, agent: "surgeon", flag: "f1" });
  const events = log.read();
  assert.deepEqual(events.map((e) => e.event), ["tirion_prompt", "tirion_retry", "tirion_reply"]);
  assert.equal((events[0].data as any).prompt, "hello there");
  assert.equal((events[2].data as any).finalText, "all done");
  assert.equal((events[2].data as any).outcomeStatus, "completed");
  assert.equal(events[0].agent, "surgeon");
});

describe("worker path (omega supervised)", () => {
  before(() => {
    process.env.OMEGA_STORE_ENCRYPTION = "off";
    configureOmegaWorkers({ enabled: true, omegaDir: mkdtempSync(join(tmpdir(), "tirion-omega-")) });
  });
  after(() => configureOmegaWorkers({ enabled: false }));

  test("success returns ok and the session id", async () => {
    const { calls } = setup(false);
    const res = await runTirion({ ...base, prompt: "do it" });
    assert.equal(res.ok, true);
    assert.equal(res.sessionId, "sess_fake123");
    assert.equal(res.finalText, "all done");
    assert.equal(calls().length, 1);
  });

  test("a usage limit is reported from stderr", async () => {
    setup(false, { FAKE_LIMIT: "1" });
    const res = await runTirion({ ...base, prompt: "do it" });
    assert.equal(res.limited, true);
    assert.match(res.limitLine ?? "", /hit your limit/);
  });

  test("failure then retry with --resume", async () => {
    const { calls } = setup(true);
    const res = await runTirion({ ...base, prompt: "do it" });
    assert.equal(res.attempts, 2);
    assert.equal(res.ok, true);
    assert.ok(calls()[1].includes("--resume"));
  });

  test("run_outcome failed with exit 0 retries", async () => {
    const { calls } = setup(false, { FAKE_OUTCOME_FAIL_FIRST: "1" });
    const res = await runTirion({ ...base, prompt: "do it" });
    assert.equal(res.attempts, 2);
    assert.equal(res.ok, true);
    assert.ok(calls()[1].includes("--resume"));
  });
});
