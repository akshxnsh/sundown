// Court send-back loop: Surgeon, checks 1 to 5, send back with a specific reason (see docs/PLAN.md).
import type { CourtVerdict } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { decideVerdict } from "./court.ts";
import type { Check } from "./court.ts";

export interface CourtPr { number: number; url: string; headSha: string }

export interface CourtLoopOpts {
  flag: string;
  /** Runs Surgeon; attempt 1 gets no reason, later attempts get the send-back reason. */
  surgeon: (retryReason?: string) => Promise<unknown>;
  /** Runs Test Medic once per flag with the failing check output. */
  testMedic: (failureOutput: string) => Promise<unknown>;
  /** Checks 1 to 3; role says whose changes are being checked. */
  checks123: (role: "surgeon" | "testMedic") => Promise<Check[]>;
  /** Check 4. */
  leftovers: () => Promise<Check>;
  /** Check 4b: the flag name is gone from the branch. */
  flagGone: () => Promise<Check>;
  /** Opens or reuses the PR; the push guard lives in the github tool. */
  openPr: () => Promise<CourtPr>;
  /** Check 5 on the PR head sha. */
  sonar: (pr: CourtPr) => Promise<Check>;
  /** Writes the specific send-back reason. */
  reason: (checks: Check[]) => Promise<string>;
  /** Called on each send_back with the failed check's name and its first line (Sonar: issue keys only, never code). */
  onLesson?: (check: string, text: string) => void;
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
}

export interface CourtState {
  attempt: number;
  retryReason?: string;
  medicRan: boolean;
  surgeonCommit: string;
}

/** Data for the court_verdict log event: outcome plus why, attempt and failed check names. */
export function verdictLogData(v: CourtVerdict): Record<string, unknown> {
  const failed = v.checks.filter((c) => !c.passed);
  const summary = failed.map((c) => `${c.name}: ${c.detail.slice(0, 200)}`).join("; ");
  const reason = v.reasonForSurgeon?.trim() || summary;
  return { outcome: v.outcome, attempt: v.attempt, failedChecks: failed.map((c) => c.name), ...(reason ? { reason } : {}) };
}

export async function runCourtLoop(o: CourtLoopOpts): Promise<CourtVerdict> {
  const maxRetries = o.maxRetries ?? 2;
  const maxInfraRetries = 2;
  const infraWaitMs = o.infraWaitMs ?? 60_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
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

    let checks: Check[] = [];
    let prUrl: string | undefined;
    for (let infraTry = 0; ; infraTry++) {
    prUrl = undefined;
    checks = await o.checks123(skipSurgeon || infraTry > 0 || medicRan ? "testMedic" : "surgeon");
    const behaviour = () => checks.find((c) => c.name === "behaviour" && !c.passed && !c.infra);
    if (!medicRan && behaviour()) {
      medicRan = true;
      const failing = behaviour()!;
      await o.testMedic(failing.detail);
      persist(attempt, true, retryReason);
      checks = await o.checks123("testMedic");
    }

    if (checks.every((c) => c.passed)) {
      checks = [...checks, await o.leftovers()];
      if (checks.every((c) => c.passed)) checks = [...checks, await o.flagGone()];
      if (checks.every((c) => c.passed)) {
        const pr = await o.openPr();
        prUrl = pr.url;
        o.onPr?.(pr);
        const ev = (event: string, data: Record<string, unknown>) => o.log.write({ agent: "court", event, flag: o.flag, data } as NewLogEvent);
        ev("push", { attempt });
        ev("pr_opened", { prNumber: pr.number, prUrl: pr.url });
        ev("sonar_wait", { headSha: pr.headSha });
        const sonar = await o.sonar(pr);
        ev("sonar_result", { status: sonar.sonarStatus ?? (sonar.passed ? "OK" : "ERROR"), issueKeys: sonar.sonarIssueKeys ?? [], timedOut: sonar.timedOut ?? false });
        checks = [...checks, sonar];
      }
    }

    const retryable = checks.filter((c) => !c.passed && c.infra && !c.timedOut);
    if (retryable.length && infraTry < maxInfraRetries) {
      for (const c of retryable) o.log.write({ agent: "court", event: "infra_retry", flag: o.flag, data: { check: c.name, attempt, retry: infraTry + 1 } } as NewLogEvent);
      await sleep(infraWaitMs);
      continue;
    }
    break;
    }

    const infra = checks.filter((c) => !c.passed && c.infra);
    if (infra.length) {
      o.state?.clear?.();
      return {
        outcome: "held",
        attempt,
        checks,
        ...(prUrl ? { prUrl } : {}),
        reasonForSurgeon: infra.map((c) => (c.name === "sonar" ? "SonarQube result unavailable" : c.detail)).join("\n"),
      };
    }

    const verdict = decideVerdict({ checks, attempt, maxRetries });
    if (prUrl) verdict.prUrl = prUrl;
    if (verdict.outcome !== "retry") {
      o.state?.clear?.();
      return verdict;
    }

    const failed = checks.filter((c) => !c.passed);
    retryReason = await o.reason(checks);
    o.log.write({
      agent: "court",
      event: "send_back",
      flag: o.flag,
      data: {
        attempt,
        failedChecks: failed.map((c) => c.name),
        sonarIssueKeys: failed.flatMap((c) => c.sonarIssueKeys ?? []),
      },
    });
    const first = failed[0];
    if (first) {
      const text = first.sonarIssueKeys?.length ? `SonarQube issues ${first.sonarIssueKeys.join(", ")}` : (first.detail.split("\n")[0] ?? "");
      o.onLesson?.(first.name, text);
    }
    // Sonar issue keys must reach the surgeon even if the reason writer dropped them.
    const missing = failed.flatMap((c) => c.sonarIssueKeys ?? []).filter((k) => !retryReason!.includes(k));
    if (missing.length) retryReason += `\nSonarQube issue keys: ${missing.join(", ")}`;
    persist(attempt + 1, false, retryReason);
  }
}
