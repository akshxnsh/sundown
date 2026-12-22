// Court send-back loop: Surgeon, checks 1 to 5, send back with a specific reason (see docs/PLAN.md).
import type { CourtVerdict } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { decideVerdict } from "./court.ts";
import type { Check } from "./court.ts";

/** Which checks a check needs to have passed: if a dependency failed, the check is skipped, never passed. */
export const CHECK_DEPENDS_ON: Record<string, readonly string[]> = {
  behaviour: ["build"],
  leftovers: ["build"],
};

/** `skipped (build failed)` when a dependency of `name` failed in `results`, else undefined. */
export function skipDetail(name: string, results: Check[]): string | undefined {
  for (const dep of CHECK_DEPENDS_ON[name] ?? []) {
    if (results.some((c) => c.name === dep && !c.passed && !c.skipped)) return `skipped (${dep} failed)`;
  }
  return undefined;
}

/** Adds a skipped entry for each listed check that has no result because a dependency failed. */
export function withSkips(results: Check[], names: Check["name"][]): Check[] {
  const out = [...results];
  for (const name of names) {
    if (out.some((c) => c.name === name)) continue;
    const detail = skipDetail(name, out);
    if (detail) out.push({ name, passed: false, skipped: true, detail });
  }
  return out;
}

export interface CourtPr { number: number; url: string; headSha: string }

/** Lets the loop start leftovers while behaviour runs: checks123 calls onBuildPassed once the build has passed. */
export interface Checks123Hooks { onBuildPassed?: () => void; parallel?: boolean }

export interface CourtLoopOpts {
  flag: string;
  /** Runs Surgeon; attempt 1 gets no reason, later attempts get the send-back reason. */
  surgeon: (retryReason?: string) => Promise<unknown>;
  /** Runs Test Medic once per flag with the failing check output. */
  testMedic: (failureOutput: string) => Promise<unknown>;
  /** Checks 1 to 3; role says whose changes are being checked. */
  checks123: (role: "surgeon" | "testMedic", hooks?: Checks123Hooks) => Promise<Check[]>;
  /** Heavy checks (behaviour, leftovers) allowed at once; default 2, 1 = fully serial. */
  courtParallel?: number;
  /** Check 4. */
  leftovers: () => Promise<Check>;
  /** Check 4b: the flag name is gone from the branch. */
  flagGone: (scope?: "all" | "nonTest") => Promise<Check>;
  /** Opens or reuses the PR; the push guard lives in the github tool. */
  openPr: () => Promise<CourtPr>;
  /** Check 5 on the PR head sha. */
  sonar: (pr: CourtPr) => Promise<Check>;
  /** Writes the specific send-back reason. */
  reason: (checks: Check[]) => Promise<string>;
  /** Called on each send_back with the failed check's name and its first line (Sonar: issue keys only, never code). */
  onLesson?: (check: string, text: string) => void | Promise<void>;
  /** Called once the PR is open. */
  onPr?: (pr: CourtPr) => void;
  log: { write(event: NewLogEvent): unknown };
  maxRetries?: number;
  /** Injectable sleep for infra retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Wait before re-running checks after an infra failure; default 60000. */
  infraWaitMs?: number;
  /** Persists loop progress so a killed run resumes without repeating work. */
  state?: { load(): CourtState | undefined; save(s: CourtState): void; clear?(): void };
  /** Current Surgeon commit, stored with every saved state. */
  surgeonCommit?: () => string;
  /** Injectable clock for court_timing (default Date.now). */
  now?: () => number;
}

export interface CourtState {
  attempt: number;
  retryReason?: string;
  medicRan: boolean;
  surgeonCommit: string;
}

/** Data for the court_verdict log event: outcome plus why, attempt and failed check names. */
export function verdictLogData(v: CourtVerdict): Record<string, unknown> {
  const failed = v.checks.filter((c) => !c.passed && !c.skipped);
  const summary = failed.map((c) => `${c.name}: ${c.detail.slice(0, 200)}`).join("; ");
  const reason = v.reasonForSurgeon?.trim() || summary;
  const untested = v.checks.flatMap((c) => c.untested ?? []);
  return { outcome: v.outcome, attempt: v.attempt, failedChecks: failed.map((c) => c.name), ...(reason ? { reason } : {}), ...(untested.length ? { untested } : {}) };
}

type CourtLog = CourtLoopOpts["log"];

/** Runs Sonar on the PR head and retries infra failures (of Sonar or of the local checks) up to maxInfraRetries times. `local` is the first local result set. */
export async function waitSonarWithInfraRetry(o: {
  pr: CourtPr; sonar: CourtLoopOpts["sonar"]; local: Check[]; rerunLocal(): Promise<Check[]>; log: CourtLog; flag: string; attempt: number;
  sleep(ms: number): Promise<void>; infraWaitMs: number; maxInfraRetries: number;
}): Promise<{ checks: Check[]; sonarMs: number }> {
  const runSonar = async (): Promise<Check> => {
    try {
      return await o.sonar(o.pr);
    } catch (e) {
      // Error name only: the message may carry URLs or tokens.
      return { name: "sonar", passed: false, infra: true, detail: `SonarQube check failed (${e instanceof Error ? e.name : "error"})` };
    }
  };
  const t0 = Date.now();
  let local = o.local;
  let sonar = await runSonar();
  let sonarMs = Date.now() - t0;
  for (let retry = 0; retry < o.maxInfraRetries; retry++) {
    const retryable = [...local, sonar].filter((c) => !c.passed && c.infra && !c.timedOut);
    if (!retryable.length) break;
    for (const c of retryable) o.log.write({ agent: "court", event: "infra_retry", flag: o.flag, data: { check: c.name, attempt: o.attempt, retry: retry + 1 } } as NewLogEvent);
    await o.sleep(o.infraWaitMs);
    if (local.some((c) => !c.passed && c.infra && !c.skipped)) local = await o.rerunLocal();
    if (retryable.some((c) => c.name === "sonar")) {
      const t1 = Date.now();
      sonar = await runSonar();
      sonarMs = Date.now() - t1;
    }
  }
  return { checks: [...local, sonar], sonarMs };
}

/** Logs send_back and the lesson; returns the reason for Surgeon with every Sonar issue key in it. */
export async function sendBack(o: { flag: string; attempt: number; checks: Check[]; reason: CourtLoopOpts["reason"]; onLesson?: CourtLoopOpts["onLesson"]; log: CourtLog }): Promise<string> {
  const failed = o.checks.filter((c) => !c.passed && !c.skipped);
  let text = await o.reason(o.checks);
  o.log.write({
    agent: "court",
    event: "send_back",
    flag: o.flag,
    data: {
      attempt: o.attempt,
      failedChecks: failed.map((c) => c.name),
      sonarIssueKeys: failed.flatMap((c) => c.sonarIssueKeys ?? []),
    },
  });
  const first = failed[0];
  if (first) {
    const lesson = first.sonarIssueKeys?.length ? `SonarQube issues ${first.sonarIssueKeys.join(", ")}` : (first.detail.split("\n")[0] ?? "");
    try {
      await o.onLesson?.(first.name, lesson);
    } catch {
      // a failing lesson write never fails a flag
    }
  }
  // Sonar issue keys must reach the surgeon even if the reason writer dropped them.
  const missing = failed.flatMap((c) => c.sonarIssueKeys ?? []).filter((k) => !text.includes(k));
  if (missing.length) text += `\nSonarQube issue keys: ${missing.join(", ")}`;
  return text;
}

/** The held verdict for infra failures (Sonar timeout or unavailable, tool errors); real failures stay visible next to them. */
export function infraHold(o: { checks: Check[]; attempt: number; prUrl?: string; sonarMs: number; headSha: string; log: CourtLog; flag: string }): CourtVerdict {
  const lines = o.checks.filter((c) => !c.passed && c.infra).map((c) => {
    if (c.name !== "sonar") return c.detail;
    const secs = Math.round(o.sonarMs / 1000);
    if (c.timedOut) {
      o.log.write({ agent: "court", event: "sonar_timeout", flag: o.flag, data: { attempt: o.attempt, headSha: o.headSha, detail: c.detail } } as NewLogEvent);
      return `SonarQube timed out or was unavailable for head ${o.headSha} after ${secs}s: ${c.detail}`;
    }
    return `SonarQube result unavailable for head ${o.headSha}: ${c.detail}`;
  });
  const real = o.checks.filter((c) => !c.passed && !c.infra && !c.skipped).map((c) => `Check "${c.name}" failed: ${c.detail}`);
  return {
    outcome: "held",
    attempt: o.attempt,
    checks: o.checks,
    ...(o.prUrl ? { prUrl: o.prUrl } : {}),
    reasonForSurgeon: [...lines, ...real].join("\n"),
  };
}

export async function runCourtLoop(o: CourtLoopOpts): Promise<CourtVerdict> {
  const maxRetries = o.maxRetries ?? 2;
  const maxInfraRetries = 2;
  const infraWaitMs = o.infraWaitMs ?? 60_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  /** Passed Sonar gates by head sha; a failed, skipped or infra result is never kept. */
  const sonarPassed = new Map<string, Check>();
  /** One Sonar wait for one head sha; the promise never rejects. */
  interface SonarRun { pr: CourtPr; startedAt: number; doneAt?: number; promise: Promise<Check> }
  const startSonar = (pr: CourtPr): SonarRun => {
    const run: SonarRun = { pr, startedAt: now(), promise: Promise.resolve({ name: "sonar", passed: false, detail: "" }) };
    run.promise = (async (): Promise<Check> => {
      const known = sonarPassed.get(pr.headSha);
      if (known) {
        o.log.write({ agent: "court", event: "check_reused", flag: o.flag, data: { check: "sonar", treeSha: pr.headSha } } as NewLogEvent);
        return known;
      }
      try {
        const c = await o.sonar(pr);
        if (c.passed && !c.skipped && !c.infra) sonarPassed.set(pr.headSha, c);
        return c;
      } catch (e) {
        // Error name only: the message may carry URLs or tokens.
        return { name: "sonar", passed: false, infra: true, detail: `SonarQube check failed (${e instanceof Error ? e.name : "error"})` };
      }
    })().then((c) => { run.doneAt = now(); return c; });
    return run;
  };
  let retryReason: string | undefined;
  let startAttempt = 1;
  let resumedMedic = false;
  const saved = o.state?.load();
  if (saved) {
    startAttempt = saved.attempt;
    retryReason = saved.retryReason;
    resumedMedic = saved.medicRan;
    const skipped = resumedMedic ? ["surgeon", "testMedic"] : [];
    o.log.write({ agent: "court", event: "court_resume", flag: o.flag, data: { attempt: startAttempt, medicRan: resumedMedic, hasRetryReason: retryReason !== undefined, skipped } } as NewLogEvent);
  }
  const persist = (attempt: number, medicRan: boolean, reason: string | undefined) =>
    o.state?.save({ attempt, medicRan, surgeonCommit: o.surgeonCommit?.() ?? "", ...(reason !== undefined ? { retryReason: reason } : {}) });

  for (let attempt = startAttempt; ; attempt++) {
    let medicRan = attempt === startAttempt && resumedMedic;
    const skipSurgeon = medicRan;
    if (!skipSurgeon) {
      await o.surgeon(retryReason);
      persist(attempt, false, retryReason);
    }

    const ev = (event: string, data: Record<string, unknown>) => o.log.write({ agent: "court", event, flag: o.flag, data } as NewLogEvent);
    const wallStart = now();
    let prUrl: string | undefined;
    // Push + open/reuse the PR (idempotent), log it, and start the Sonar wait without awaiting it.
    const push = async (): Promise<CourtPr> => {
      const pr = await o.openPr();
      prUrl = pr.url;
      o.onPr?.(pr);
      ev("push", { attempt });
      ev("pr_opened", { prNumber: pr.number, prUrl: pr.url });
      ev("sonar_wait", { headSha: pr.headSha });
      return pr;
    };
    let sonarRun = startSonar(await push());
    // After Test Medic's commits: re-push; a new head sha gets its own Sonar wait, the old one is dropped (it never rejects, so no unhandled rejection).
    const repush = async () => {
      const pr = await push();
      if (pr.headSha !== sonarRun.pr.headSha) sonarRun = startSonar(pr);
    };

    let checks: Check[] = [];
    let localMs = 0;
    let waitedMs = 0;
    // Results of this attempt; an infra retry re-runs only what failed with infra (or never ran).
    let localRes: Check[] | undefined;
    let leftoversRes: Check | undefined;
    let flagRes: { scope: "all" | "nonTest"; check: Check } | undefined;
    // Leftovers started alongside behaviour; settles to a value or an error, never rejects.
    const parallel = (o.courtParallel ?? 2) > 1;
    const early: { p?: Promise<{ v: Check } | { e: unknown }> } = {};
    const parallelHooks = (): Checks123Hooks | undefined => parallel
      ? { parallel: true, onBuildPassed: () => { early.p ??= o.leftovers().then((v) => ({ v }), (e: unknown) => ({ e })); } }
      : undefined;
    for (let infraTry = 0; ; infraTry++) {
    const localStart = now();
    if (!localRes || localRes.some((c) => !c.passed && c.infra && !c.skipped)) {
      // Overlap only on the first pass; an infra retry runs alone.
      let local = await o.checks123(skipSurgeon || infraTry > 0 || medicRan ? "testMedic" : "surgeon", infraTry === 0 && !leftoversRes ? parallelHooks() : undefined);
      const behaviour = () => local.find((c) => c.name === "behaviour" && !c.passed && !c.infra && !c.skipped);
      if (!medicRan && behaviour()) {
        medicRan = true;
        const failing = behaviour()!;
        // Let the overlapped leftovers finish before the tree changes; its result is for the old tree.
        if (early.p) { await early.p; early.p = undefined; }
        await o.testMedic(failing.detail);
        persist(attempt, true, retryReason);
        await repush();
        local = await o.checks123("testMedic", parallelHooks());
        // The tree changed: nothing from before Test Medic's commit counts.
        leftoversRes = undefined;
        flagRes = undefined;
      }
      localRes = withSkips(local, ["behaviour"]);
    }
    const local = localRes;
    if (early.p) {
      const r = await early.p;
      early.p = undefined;
      if ("e" in r) throw r.e;
      leftoversRes = r.v;
    }

    // Dependent checks run unless a check they depend on failed; independent ones always run.
    const leftSkip = skipDetail("leftovers", local);
    if (leftSkip) leftoversRes = { name: "leftovers", passed: false, skipped: true, detail: leftSkip };
    else if (!leftoversRes || leftoversRes.skipped || (!leftoversRes.passed && leftoversRes.infra)) leftoversRes = await o.leftovers();
    // Full scope only when the rest is green (the final tree); otherwise the cheap non-test look.
    const scope = local.every((c) => c.passed) ? "all" : "nonTest";
    if (!flagRes || (!flagRes.check.passed && flagRes.check.infra) || (scope === "all" && flagRes.scope === "nonTest" && flagRes.check.passed)) {
      flagRes = { scope, check: await o.flagGone(scope) };
    }
    const localAll = [...local, leftoversRes, flagRes.check];
    localMs += now() - localStart;

    // Sonar always runs: it does not depend on build or tests. Wait for the latest head sha.
    const waitStart = now();
    const sonar = await sonarRun.promise;
    waitedMs += now() - waitStart;
    ev("sonar_result", { status: sonar.sonarStatus ?? (sonar.passed ? "OK" : "ERROR"), issueKeys: sonar.sonarIssueKeys ?? [], timedOut: sonar.timedOut ?? false });
    checks = [...localAll, sonar];

    const retryable = checks.filter((c) => !c.passed && c.infra && !c.timedOut);
    if (retryable.length && infraTry < maxInfraRetries) {
      for (const c of retryable) o.log.write({ agent: "court", event: "infra_retry", flag: o.flag, data: { check: c.name, attempt, retry: infraTry + 1 } } as NewLogEvent);
      await sleep(infraWaitMs);
      // Only a retryable Sonar failure restarts the wait (same sha); otherwise reuse it.
      if (retryable.some((c) => c.name === "sonar")) sonarRun = startSonar(sonarRun.pr);
      continue;
    }
    break;
    }

    // Timing evidence: what the parallel order saved against the old sequential one.
    const sonarMs = (sonarRun.doneAt ?? now()) - sonarRun.startedAt;
    const wallMs = now() - wallStart;
    const sequentialMs = localMs + sonarMs;
    ev("court_timing", { attempt, localMs, sonarMs, waitedMs, wallMs, sequentialMs, savedMs: Math.max(0, sequentialMs - wallMs) });

    if (checks.some((c) => !c.passed && c.infra)) {
      o.state?.clear?.();
      return infraHold({ checks, attempt, prUrl, sonarMs, headSha: sonarRun.pr.headSha, log: o.log, flag: o.flag });
    }

    const verdict = decideVerdict({ checks, attempt, maxRetries });
    if (prUrl) verdict.prUrl = prUrl;
    if (verdict.outcome !== "retry") {
      o.state?.clear?.();
      return verdict;
    }

    retryReason = await sendBack({ flag: o.flag, attempt, checks, reason: o.reason, onLesson: o.onLesson, log: o.log });
    persist(attempt + 1, false, retryReason);
  }
}
