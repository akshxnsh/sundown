import test from "node:test";
import assert from "node:assert/strict";
import { fallbackReason, writeReason } from "./reason.ts";
import type { Check } from "./court.ts";
import type { NewLogEvent } from "../log.ts";

const checks: Check[] = [
  { name: "build", passed: true, detail: "ok" },
  { name: "sonar", passed: false, detail: "quality gate ERROR", sonarIssueKeys: ["AX-1", "AX-2"] },
];

function fakeLog() {
  const events: NewLogEvent[] = [];
  return { events, write: (e: NewLogEvent) => (events.push(e), e) };
}

test("model text containing every sonar key is accepted", async () => {
  const log = fakeLog();
  let prompt = "";
  const text = "Fix AX-1 and AX-2 in src/a.go by removing the unused helper.";
  const r = await writeReason({ flag: "f", checks, diffStat: "1 file", log, askModel: async (p) => ((prompt = p), text) });
  assert.equal(r, text);
  assert.match(prompt, /AX-1/);
  assert.match(prompt, /1 file/);
  assert.deepEqual(log.events[0]!.data, { source: "model", reason: text });
  assert.equal(log.events[0]!.event, "send_back_reason");
});

test("model text missing a sonar key is rejected", async () => {
  const log = fakeLog();
  const r = await writeReason({ flag: "f", checks, log, askModel: async () => "Fix AX-1 only." });
  assert.match(r, /sonar: quality gate ERROR/);
  assert.match(r, /AX-1/);
  assert.match(r, /AX-2/);
  assert.equal((log.events[0]!.data as { source: string }).source, "fallback");
});

test("model that throws falls back", async () => {
  const log = fakeLog();
  const r = await writeReason({ flag: "f", checks, log, askModel: async () => { throw new Error("down"); } });
  assert.match(r, /^sonar: /);
  assert.equal((log.events[0]!.data as { source: string }).source, "fallback");
});

test("empty and overlong model text is rejected", async () => {
  const log = fakeLog();
  const one: Check[] = [{ name: "build", passed: false, detail: "x".repeat(500) }];
  const empty = await writeReason({ flag: "f", checks: one, log, askModel: async () => "  " });
  assert.equal(empty, `build: ${"x".repeat(500)}`);
  const long = await writeReason({ flag: "f", checks: one, log, askModel: async () => "y".repeat(1200) });
  assert.equal(long, empty);
});

test("long detail keeps both ends within the cap; short is unchanged", () => {
  const long = `HEAD${"m".repeat(5000)}TAIL`;
  const r = fallbackReason([{ name: "build", passed: false, detail: long }]);
  assert.match(r, /HEAD/);
  assert.match(r, /TAIL/);
  assert.match(r, /\[\.\.\. cut \.\.\.\]/);
  assert.ok(r.length <= 2500 + "build: ".length);
  assert.equal(fallbackReason([{ name: "build", passed: false, detail: "short" }]), "build: short");
});

test("total cap holds and sonar keys survive", () => {
  const many: Check[] = Array.from({ length: 5 }, (_, i) => ({ name: "build" as const, passed: false, detail: "z".repeat(4000), sonarIssueKeys: [`K-${i}`] }));
  const r = fallbackReason(many);
  for (let i = 0; i < 5; i++) assert.match(r, new RegExp(`K-${i}`));
  assert.ok(r.length < 6000 + 5 * 80);
});

test("leftovers keeps every file:line up to 30", () => {
  const detail = Array.from({ length: 30 }, (_, i) => `pkg/file${i}.go:${i + 1} unused ${"q".repeat(150)}`).join("\n");
  const r = fallbackReason([{ name: "leftovers", passed: false, detail }]);
  for (let i = 0; i < 30; i++) assert.ok(r.includes(`pkg/file${i}.go:${i + 1}`), `missing ${i}`);
});

test("empty checks returns an empty string", async () => {
  const log = fakeLog();
  let called = false;
  const r = await writeReason({ flag: "f", checks: [], log, askModel: async () => ((called = true), "x") });
  assert.equal(r, "");
  assert.equal(called, false);
});
