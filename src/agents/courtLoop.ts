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
  /** Opens or reuses the PR; the push guard lives in the github tool. */
  openPr: () => Promise<CourtPr>;
  /** Check 5 on the PR head sha. */
  sonar: (pr: CourtPr) => Promise<Check>;
  /** Writes the specific send-back reason. */
  reason: (checks: Check[]) => Promise<string>;
  log: { write(event: NewLogEvent): unknown };
  maxRetries?: number;
}

export async function runCourtLoop(o: CourtLoopOpts): Promise<CourtVerdict> {
  const maxRetries = o.maxRetries ?? 2;
  let medicRan = false;
  let retryReason: string | undefined;

  for (let attempt = 1; ; attempt++) {
    await o.surgeon(retryReason);

    let checks = await o.checks123("surgeon");
    const behaviour = () => checks.find((c) => c.name === "behaviour" && !c.passed && !c.infra);
    if (!medicRan && behaviour()) {
      medicRan = true;
      const failing = behaviour()!;
      await o.testMedic(failing.detail);
      checks = await o.checks123("testMedic");
    }

    let prUrl: string | undefined;
    if (checks.every((c) => c.passed)) {
      checks = [...checks, await o.leftovers()];
      if (checks.every((c) => c.passed)) {
        const pr = await o.openPr();
        prUrl = pr.url;
        checks = [...checks, await o.sonar(pr)];
      }
    }

    const infra = checks.filter((c) => !c.passed && c.infra);
    if (infra.length) {
      return {
        outcome: "held",
        attempt,
        checks,
        ...(prUrl ? { prUrl } : {}),
        reasonForSurgeon: infra.map((c) => c.detail).join("\n"),
      };
    }

    const verdict = decideVerdict({ checks, attempt, maxRetries });
    if (prUrl) verdict.prUrl = prUrl;
    if (verdict.outcome !== "retry") return verdict;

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
    // Sonar issue keys must reach the surgeon even if the reason writer dropped them.
    const missing = failed.flatMap((c) => c.sonarIssueKeys ?? []).filter((k) => !retryReason!.includes(k));
    if (missing.length) retryReason += `\nSonarQube issue keys: ${missing.join(", ")}`;
  }
}
