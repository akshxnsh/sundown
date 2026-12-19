// Court loop: local checks run in parallel with the SonarQube wait (fakes only, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCourtLoop } from "./courtLoop.ts";
import type { CourtLoopOpts, CourtPr } from "./courtLoop.ts";
import { fallbackReason } from "./reason.ts";
import type { Check } from "./court.ts";

const ok = (name: Check["name"]): Check => ({ name, passed: true, detail: "ok" });
const pr = (sha: string): CourtPr => ({ number: 7, url: "https://example.test/pr/7", headSha: sha });
const red: Check = { name: "sonar", passed: false, detail: "quality gate ERROR\nAX-1: smell one", sonarIssueKeys: ["AX-1"] };
const leftoverBad: Check = { name: "leftovers", passed: false, detail: "a.go:3 unused helper oldHelper" };
const timeout: Check = { name: "sonar", passed: false, infra: true, timedOut: true, detail: "no gate result" };
const good = (): Check[] => [ok("boundaries"), ok("build"), ok("behaviour")];
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function setup(over: Partial<CourtLoopOpts> = {}) {
  const events: any[] = [];
  const reasons: (string | undefined)[] = [];
  const order: string[] = [];
  let medic = 0;
  const opts: CourtLoopOpts = {
    flag: "f",
    surgeon: async (r) => { reasons.push(r); },
    testMedic: async () => { medic++; },
    checks123: async () => good(),
    leftovers: async () => ok("leftovers"),
    flagGone: async () => ok("flagGone"),
    openPr: async () => pr("sha1"),
    sonar: async () => ok("sonar"),
    reason: async (c) => fallbackReason(c),
    log: { write: (e) => { events.push(e); } },
    sleep: async () => {},
    ...over,
  };
  return { opts, events, reasons, order, medic: () => medic };
}

/** checks123 fake that calls the build-passed hook, then runs behaviour; leftovers is tracked for overlap. */
function overlap(behaviour: Check, leftovers: Check, over: { hooksSeen?: unknown[] } = {}) {
  let active = 0;
  const st = { max: 0 };
  const track = async <T>(fn: () => T): Promise<T> => {
    active++;
    st.max = Math.max(st.max, active);
    try { await wait(15); return fn(); } finally { active--; }
  };
  const checks123: CourtLoopOpts["checks123"] = async (_role, hooks) => {
    over.hooksSeen?.push(hooks);
    hooks?.onBuildPassed?.();
    await track(() => 0);
    return [ok("boundaries"), ok("build"), behaviour];
  };
  const leftoversFn = () => track(() => leftovers);
  return { st, checks123, leftoversFn };
}
const behaviourBad: Check = { name: "behaviour", passed: false, detail: "failing tests: TestA" };
const leftBad: Check = { name: "leftovers", passed: false, detail: "a.go:3 unused helper oldHelper" };

test("behaviour and leftovers overlap by default; courtParallel 1 never overlaps; same Check arrays", async () => {
  const run = async (courtParallel: number) => {
    const f = overlap(behaviourBad, leftBad);
    const s = setup({ checks123: f.checks123, leftovers: f.leftoversFn, courtParallel, maxRetries: 0 });
    return { v: await runCourtLoop(s.opts), max: f.st.max };
  };
  const par = await run(2);
  const ser = await run(1);
  assert.equal(par.max, 2);
  assert.equal(ser.max, 1);
  assert.deepEqual(par.v.checks, ser.v.checks);
  assert.deepEqual(par.v.checks.map((c) => c.name), ["boundaries", "build", "behaviour", "leftovers", "flagGone", "sonar"]);
});

test("both failures reach the Surgeon in one round, behaviour before leftovers", async () => {
  const f = overlap(behaviourBad, leftBad);
  const s = setup({ checks123: f.checks123, leftovers: f.leftoversFn, maxRetries: 1 });
  await runCourtLoop(s.opts);
  const reason = s.reasons[1]!;
  assert.ok(reason.includes("TestA") && reason.includes("oldHelper"));
  assert.ok(reason.indexOf("TestA") < reason.indexOf("oldHelper"));
  assert.equal(s.medic(), 2, "Test Medic still runs on a behaviour failure");
});

test("a contention timeout is infra, never a pass, and is retried alone", async () => {
  const hooksSeen: unknown[] = [];
  let n = 0;
  const timeoutBehaviour: Check = { name: "behaviour", passed: false, infra: true, detail: "touched units: timed out" };
  const f = overlap(timeoutBehaviour, ok("leftovers"), { hooksSeen });
  const checks123: CourtLoopOpts["checks123"] = async (role, hooks) => {
    const r = await f.checks123(role, hooks);
    return ++n === 1 ? r : [ok("boundaries"), ok("build"), ok("behaviour")];
  };
  const s = setup({ checks123, leftovers: f.leftoversFn });
  const v = await runCourtLoop(s.opts);
  assert.deepEqual(s.events.filter((e) => e.event === "infra_retry").map((e) => e.data.check), ["behaviour"]);
  assert.equal(v.outcome, "ready");
  assert.notEqual((hooksSeen[0] as { parallel?: boolean }).parallel, undefined);
  assert.equal(hooksSeen[1], undefined, "the retry runs without overlap");
  assert.equal(s.medic(), 0, "infra never triggers Test Medic");
});

test("checks pass + sonar green -> ready", async () => {
  const s = setup();
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 1);
  assert.equal(v.reasonForSurgeon, undefined);
  assert.deepEqual(v.checks.map((c) => c.name), ["boundaries", "build", "behaviour", "leftovers", "flagGone", "sonar"]);
  assert.equal(v.prUrl, pr("sha1").url);
});

test("checks pass + sonar red -> retry prompt has issue keys and messages", async () => {
  let n = 0;
  const s = setup({ sonar: async () => (++n === 1 ? red : ok("sonar")) });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /AX-1/);
  assert.match(s.reasons[1]!, /smell one/);
});

test("checks fail + sonar green -> retry with the local reason", async () => {
  let n = 0;
  const s = setup({ leftovers: async () => (++n === 1 ? leftoverBad : ok("leftovers")) });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /oldHelper/);
  assert.doesNotMatch(s.reasons[1]!, /sonar/);
});

test("checks fail + sonar red -> ONE retry prompt with both failures", async () => {
  let n = 0;
  let m = 0;
  const s = setup({
    leftovers: async () => (++n === 1 ? leftoverBad : ok("leftovers")),
    sonar: async () => (++m === 1 ? red : ok("sonar")),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 1);
  assert.match(s.reasons[1]!, /oldHelper/);
  assert.match(s.reasons[1]!, /AX-1/);
});

for (const maxRetries of [2, 1]) {
  test(`send-back limit: failing every attempt holds after ${maxRetries} send-backs`, async () => {
    const s = setup({ maxRetries, leftovers: async () => leftoverBad, sonar: async () => red });
    const v = await runCourtLoop(s.opts);
    assert.equal(v.outcome, "held");
    assert.equal(v.attempt, maxRetries + 1);
    assert.equal(s.events.filter((e) => e.event === "send_back").length, maxRetries);
    assert.equal(s.reasons.length, maxRetries + 1);
    assert.ok(v.checks.some((c) => c.name === "sonar" && !c.passed));
  });
}

test("sonar starts before local checks; verdict waits for sonar even when checks fail fast", async () => {
  const s = setup({
    maxRetries: 0,
    openPr: async () => { s.order.push("openPr"); return pr("sha1"); },
    sonar: async () => { s.order.push("sonarStart"); await wait(40); s.order.push("sonarEnd"); return ok("sonar"); },
    checks123: async () => { s.order.push("checks123Start"); s.order.push("checks123End"); return [{ name: "boundaries", passed: false, detail: "bad" }]; },
  });
  const v = await runCourtLoop(s.opts);
  assert.deepEqual(s.order, ["openPr", "sonarStart", "checks123Start", "checks123End", "sonarEnd"]);
  assert.equal(v.outcome, "held");
  assert.deepEqual(v.checks.map((c) => c.name), ["boundaries", "leftovers", "flagGone", "sonar"]);
});

test("real parallelism: 200ms checks + 200ms sonar finish well under 380ms", async () => {
  const s = setup({
    checks123: async () => { await wait(200); return good(); },
    sonar: async () => { await wait(200); return ok("sonar"); },
  });
  const t0 = Date.now();
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.ok(Date.now() - t0 < 380, `took ${Date.now() - t0}ms`);
  const t = s.events.find((e) => e.event === "court_timing");
  assert.ok(t.data.savedMs > 100, `saved ${t.data.savedMs}`);
});

test("court_timing arithmetic with a fake clock", async () => {
  let clock = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const s = setup({
    now: () => clock,
    sonar: async () => { await gate; clock = 500; return ok("sonar"); },
    checks123: async () => { clock = 200; setTimeout(release, 0); return good(); },
  });
  await runCourtLoop(s.opts);
  const t = s.events.filter((e) => e.event === "court_timing");
  assert.equal(t.length, 1);
  assert.deepEqual(t[0].data, { attempt: 1, localMs: 200, sonarMs: 500, waitedMs: 300, wallMs: 500, sequentialMs: 700, savedMs: 200 });
});

test("stale sha: verdict uses the sonar result of the latest head; old late rejection is harmless", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let pushes = 0;
    let calls = 0;
    const seen: string[] = [];
    let n = 0;
    const s = setup({
      openPr: async () => pr(++pushes === 1 ? "old" : "new"),
      sonar: async (p) => {
        seen.push(p.headSha);
        if (p.headSha === "old") { await wait(30); throw new Error("late failure token=secret"); }
        return { name: "sonar", passed: true, detail: "gate for new" };
      },
      checks123: async () => (++calls === 1 ? [ok("boundaries"), ok("build"), { name: "behaviour", passed: false, detail: "FAIL" }] : good()),
      leftovers: async () => { n++; return ok("leftovers"); },
    });
    const v = await runCourtLoop(s.opts);
    await wait(60);
    assert.equal(v.outcome, "ready");
    assert.deepEqual(seen, ["old", "new"]);
    assert.equal(v.checks.at(-1)!.detail, "gate for new");
    assert.equal(s.medic(), 1);
    assert.equal(unhandled.length, 0);
    assert.equal(n, 1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("attempt 2 starts a fresh sonar wait for its new sha", async () => {
  let pushes = 0;
  const seen: string[] = [];
  const s = setup({
    openPr: async () => pr(`sha${++pushes}`),
    sonar: async (p) => { seen.push(p.headSha); return p.headSha === "sha1" ? red : ok("sonar"); },
  });
  const v = await runCourtLoop(s.opts);
  assert.deepEqual(seen, ["sha1", "sha2"]);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.equal(v.checks.at(-1)!.passed, true);
});

test("sonar timeout -> held with sha, sonar_timeout event, never ready", async () => {
  const s = setup({ sonar: async () => timeout });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(v.attempt, 1);
  assert.match(v.reasonForSurgeon!, /SonarQube timed out or was unavailable for head sha1/);
  assert.match(v.reasonForSurgeon!, /no gate result/);
  const e = s.events.find((x) => x.event === "sonar_timeout");
  assert.deepEqual(e.data, { attempt: 1, headSha: "sha1", detail: "no gate result" });
  assert.ok(s.events.some((x) => x.event === "court_timing"));
});

test("sonar timeout with a local failure -> held, both mentioned", async () => {
  const s = setup({ sonar: async () => timeout, leftovers: async () => leftoverBad });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.match(v.reasonForSurgeon!, /timed out or was unavailable for head sha1/);
  assert.match(v.reasonForSurgeon!, /oldHelper/);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 0);
});

test("sonar that rejects -> held as infra, no unhandled rejection, no secret in the reason", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const s = setup({ sonar: async () => { throw new Error("boom token=secret"); } });
    const v = await runCourtLoop(s.opts);
    await wait(20);
    assert.equal(v.outcome, "held");
    assert.match(v.reasonForSurgeon!, /SonarQube result unavailable for head sha1/);
    assert.doesNotMatch(v.reasonForSurgeon!, /secret/);
    assert.equal(v.checks.at(-1)!.infra, true);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("docker infra failure then fine: infra_retry, sonar not restarted, ready", async () => {
  let c = 0;
  let sonarCalls = 0;
  const s = setup({
    checks123: async () => (++c === 1 ? [{ name: "build", passed: false, infra: true, detail: "docker down" }] : good()),
    sonar: async () => { sonarCalls++; return ok("sonar"); },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(sonarCalls, 1);
  assert.deepEqual(s.events.filter((e) => e.event === "infra_retry").map((e) => e.data.check), ["build"]);
});

test("docker infra failure every time -> held after 2 retries; real sonar failure still mentioned", async () => {
  let c = 0;
  let sonarCalls = 0;
  const s = setup({
    checks123: async () => { c++; return [{ name: "build", passed: false, infra: true, detail: "docker down" }]; },
    sonar: async () => { sonarCalls++; return red; },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(c, 3);
  assert.equal(sonarCalls, 1);
  assert.equal(s.events.filter((e) => e.event === "infra_retry").length, 2);
  assert.match(v.reasonForSurgeon!, /docker down/);
  assert.match(v.reasonForSurgeon!, /AX-1/);
});

test("retryable sonar infra failure restarts the wait for the same sha", async () => {
  let sonarCalls = 0;
  const shas: string[] = [];
  const s = setup({
    sonar: async (p) => { shas.push(p.headSha); return ++sonarCalls === 1 ? { name: "sonar", passed: false, infra: true, detail: "net down" } : ok("sonar"); },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.deepEqual(shas, ["sha1", "sha1"]);
});

test("resume still skips surgeon/medic and pushes + starts sonar before the checks", async () => {
  const s = setup({
    state: { load: () => ({ attempt: 1, medicRan: true, surgeonCommit: "a".repeat(40) }), save: () => {} },
    openPr: async () => { s.order.push("openPr"); return pr("sha1"); },
    sonar: async () => { s.order.push("sonarStart"); return ok("sonar"); },
    checks123: async () => { s.order.push("checks123"); return good(); },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(s.reasons.length, 0);
  assert.equal(s.medic(), 0);
  assert.deepEqual(s.order, ["openPr", "sonarStart", "checks123"]);
});

// A build failure skips only what depends on it; Sonar still runs and is part of the send-back.
const buildBad = (): Check[] => [ok("boundaries"), { name: "build", passed: false, detail: "main.go:9: undefined: foo" }];

test("build fails -> dependents skipped, independents and sonar still run, one send-back", async () => {
  let calls = 0;
  let leftoverCalls = 0;
  const flagScopes: (string | undefined)[] = [];
  const s = setup({
    checks123: async () => (++calls === 1 ? buildBad() : good()),
    leftovers: async () => { leftoverCalls++; return ok("leftovers"); },
    flagGone: async (scope) => { flagScopes.push(scope); return ok("flagGone"); },
    sonar: async (p) => (p.headSha === "sha1" ? red : ok("sonar")),
    openPr: (() => { let n = 0; return async () => pr(`sha${++n}`); })(),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /undefined: foo/);
  assert.match(s.reasons[1]!, /AX-1/);
  assert.doesNotMatch(s.reasons[1]!, /skipped/);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 1);
  assert.equal(s.events.filter((e) => e.event === "sonar_skipped").length, 0);
  assert.equal(leftoverCalls, 1, "leftovers skipped in round 1");
  assert.deepEqual(flagScopes, ["nonTest", "all"]);
});

test("build fails: Check list shows `skipped (build failed)`, never passed", async () => {
  const s = setup({ maxRetries: 0, checks123: async () => buildBad() });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.deepEqual(v.checks.map((c) => c.name), ["boundaries", "build", "behaviour", "leftovers", "flagGone", "sonar"]);
  for (const n of ["behaviour", "leftovers"]) {
    const c = v.checks.find((x) => x.name === n)!;
    assert.equal(c.passed, false);
    assert.equal(c.skipped, true);
    assert.equal(c.detail, "skipped (build failed)");
  }
  assert.equal(v.checks.find((c) => c.name === "flagGone")!.passed, true);
  assert.equal(v.checks.find((c) => c.name === "sonar")!.passed, true);
});

test("build fails + flag still in non-test code + sonar red -> ONE round reports all", async () => {
  const flagBad: Check = { name: "flagGone", passed: false, detail: "still references f: a.go:1" };
  let calls = 0;
  const s = setup({
    checks123: async () => (++calls === 1 ? buildBad() : good()),
    flagGone: async (scope) => (scope === "nonTest" && calls === 1 ? flagBad : ok("flagGone")),
    sonar: async (p) => (p.headSha === "sha1" ? red : ok("sonar")),
    openPr: (() => { let n = 0; return async () => pr(`sha${++n}`); })(),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.attempt, 2);
  assert.match(s.reasons[1]!, /undefined: foo/);
  assert.match(s.reasons[1]!, /still references f/);
  assert.match(s.reasons[1]!, /AX-1/);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 1);
});

test("build fails on every attempt -> held after the retry limit", async () => {
  const s = setup({ checks123: async () => buildBad() });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(v.attempt, 3);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 2);
});

test("sonar infra failure then success does not call checks (build/test) again", async () => {
  let checkCalls = 0;
  let leftoverCalls = 0;
  let flagCalls = 0;
  let sonarCalls = 0;
  const s = setup({
    checks123: async () => { checkCalls++; return good(); },
    leftovers: async () => { leftoverCalls++; return ok("leftovers"); },
    flagGone: async () => { flagCalls++; return ok("flagGone"); },
    sonar: async () => (++sonarCalls === 1 ? { name: "sonar", passed: false, infra: true, detail: "net down" } : ok("sonar")),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(sonarCalls, 2);
  assert.deepEqual([checkCalls, leftoverCalls, flagCalls], [1, 1, 1]);
});

test("a failed or skipped result is never reused: build infra retry re-runs checks, dependents run after", async () => {
  let c = 0;
  let leftoverCalls = 0;
  const s = setup({
    checks123: async () => (++c === 1 ? [ok("boundaries"), { name: "build", passed: false, infra: true, detail: "docker down" }] : good()),
    leftovers: async () => { leftoverCalls++; return ok("leftovers"); },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(c, 2);
  assert.equal(leftoverCalls, 1, "skipped leftovers ran once the build was fine");
  assert.ok(v.checks.every((x) => x.passed && !x.skipped));
});

test("nonTest flagGone pass is re-run in full scope once the rest is green", async () => {
  let c = 0;
  const scopes: (string | undefined)[] = [];
  const s = setup({
    checks123: async () => (++c === 1 ? [ok("boundaries"), { name: "build", passed: false, infra: true, detail: "docker down" }] : good()),
    flagGone: async (scope) => { scopes.push(scope); return ok("flagGone"); },
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.deepEqual(scopes, ["nonTest", "all"]);
});

test("build infra failure is still retried then held", async () => {
  let c = 0;
  const s = setup({ checks123: async () => { c++; return [{ name: "build", passed: false, infra: true, detail: "docker down" }]; } });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "held");
  assert.equal(c, 3);
  assert.equal(s.events.filter((e) => e.event === "infra_retry").length, 2);
  assert.equal(s.events.filter((e) => e.event === "sonar_skipped").length, 0);
});

test("behaviour fails + sonar red -> one prompt with both", async () => {
  let c = 0;
  let m = 0;
  const bad = (): Check[] => [ok("boundaries"), ok("build"), { name: "behaviour", passed: false, detail: "FAIL TestA" }];
  const s = setup({
    checks123: async () => (++c <= 2 ? bad() : good()),
    sonar: async () => (++m === 1 ? red : ok("sonar")),
  });
  const v = await runCourtLoop(s.opts);
  assert.equal(v.outcome, "ready");
  assert.equal(v.attempt, 2);
  assert.equal(s.events.filter((e) => e.event === "send_back").length, 1);
  assert.match(s.reasons[1]!, /FAIL TestA/);
  assert.match(s.reasons[1]!, /AX-1/);
  assert.equal(s.events.filter((e) => e.event === "sonar_skipped").length, 0);
});
