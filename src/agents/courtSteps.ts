// Court's loop as separate Omega steps: checks, Test Medic, verdict (see docs/PLAN.md, Phase 3).
import type { CourtVerdict } from "../types.ts";
import type { NewLogEvent } from "../log.ts";
import { decideVerdict } from "./court.ts";
import type { Check } from "./court.ts";
import { infraHold, sendBack, skipDetail, waitSonarWithInfraRetry, withSkips } from "./courtLoop.ts";
import type { CourtLoopOpts, CourtPr } from "./courtLoop.ts";
import { throwIfStopped } from "../crew/stepAbort.ts";

export interface CourtStepDeps {
  checks123: CourtLoopOpts["checks123"];
  leftovers: CourtLoopOpts["leftovers"];
  flagGone: CourtLoopOpts["flagGone"];
  openPr: CourtLoopOpts["openPr"];
  sonar: CourtLoopOpts["sonar"];
  reason: CourtLoopOpts["reason"];
  testMedic(failureOutput: string): Promise<unknown>;
  onLesson?: CourtLoopOpts["onLesson"];
  onPr?: CourtLoopOpts["onPr"];
  log: CourtLoopOpts["log"];
  flag: string;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  infraWaitMs?: number;
}

export interface CourtCheckOut { attempt: number; pr: CourtPr; local: Check[]; behaviourFailure?: string }
export interface TestMedicOut { ran: boolean; pr?: CourtPr }
export interface CourtVerdictOut extends CourtVerdict { again: boolean }

const MAX_INFRA_RETRIES = 2;

function ev(d: CourtStepDeps, event: string, data: Record<string, unknown>): void {
  d.log.write({ agent: "court", event, flag: d.flag, data } as NewLogEvent);
}

/** Opens or reuses the PR and writes the push, pr_opened and sonar_wait events runCourtLoop writes. */
async function pushPr(d: CourtStepDeps, attempt: number): Promise<CourtPr> {
  throwIfStopped();
  const pr = await d.openPr();
  d.onPr?.(pr);
  ev(d, "push", { attempt });
  ev(d, "pr_opened", { prNumber: pr.number, prUrl: pr.url });
  ev(d, "sonar_wait", { headSha: pr.headSha });
  return pr;
}

export async function courtCheckStep(d: CourtStepDeps, attempt: number): Promise<CourtCheckOut> {
  const pr = await pushPr(d, attempt);
  const local = withSkips(await d.checks123("surgeon"), ["behaviour"]);
  const failing = local.find((c) => c.name === "behaviour" && !c.passed && !c.infra && !c.skipped);
  return { attempt, pr, local, ...(failing ? { behaviourFailure: failing.detail } : {}) };
}

export async function testMedicStepV2(d: CourtStepDeps, check: CourtCheckOut): Promise<TestMedicOut> {
  if (check.behaviourFailure === undefined) return { ran: false };
  await d.testMedic(check.behaviourFailure);
  return { ran: true, pr: await pushPr(d, check.attempt) };
}

/** Adds leftovers and flagGone to the checks 1 to 3, with today's skip and scope rules. */
async function withDependentChecks(d: CourtStepDeps, local: Check[]): Promise<Check[]> {
  const skip = skipDetail("leftovers", local);
  const leftovers: Check = skip ? { name: "leftovers", passed: false, skipped: true, detail: skip } : await d.leftovers();
  // Full scope only when the rest is green (the final tree); otherwise the cheap non-test look.
  const scope = local.every((c) => c.passed) ? "all" : "nonTest";
  return [...local, leftovers, await d.flagGone(scope)];
}

async function newestLocal(d: CourtStepDeps): Promise<Check[]> {
  return withSkips(await d.checks123("testMedic"), ["behaviour"]);
}

export async function courtVerdictStep(d: CourtStepDeps, check: CourtCheckOut, medic: TestMedicOut): Promise<CourtVerdictOut> {
  const attempt = check.attempt;
  const pr = medic.pr ?? check.pr;
  const local = medic.ran ? await newestLocal(d) : check.local;
  const { checks, sonarMs } = await waitSonarWithInfraRetry({
    pr,
    sonar: d.sonar,
    local: await withDependentChecks(d, local),
    rerunLocal: async () => withDependentChecks(d, await newestLocal(d)),
    log: d.log,
    flag: d.flag,
    attempt,
    sleep: d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
    infraWaitMs: d.infraWaitMs ?? 60_000,
    maxInfraRetries: MAX_INFRA_RETRIES,
  });
  throwIfStopped();
  const sonar = checks.find((c) => c.name === "sonar");
  ev(d, "sonar_result", { status: sonar?.sonarStatus ?? (sonar?.passed ? "OK" : "ERROR"), issueKeys: sonar?.sonarIssueKeys ?? [], timedOut: sonar?.timedOut ?? false });
  if (checks.some((c) => !c.passed && c.infra)) {
    return { ...infraHold({ checks, attempt, prUrl: pr.url, sonarMs, headSha: pr.headSha, log: d.log, flag: d.flag }), again: false };
  }
  const verdict = decideVerdict({ checks, attempt, maxRetries: d.maxRetries ?? 2 });
  verdict.prUrl = pr.url;
  if (verdict.outcome === "retry") {
    verdict.reasonForSurgeon = await sendBack({ flag: d.flag, attempt, checks, reason: d.reason, onLesson: d.onLesson, log: d.log });
  }
  return { ...verdict, again: verdict.outcome === "retry" };
}
