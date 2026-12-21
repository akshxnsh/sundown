// Synthetic run logs shared by the report tests.
import type { LogLine } from "../editor/facts.ts";

export type Spec = [time: string, agent: string, event: string, flag?: string, data?: unknown];

export function mk(specs: Spec[]): LogLine[] {
  return specs.map(([time, agent, event, flag, data], i) => ({
    line: i + 1,
    event: { ts: `2026-12-19T${time}Z`, runId: "r-1", agent: agent as LogLine["event"]["agent"], event, ...(flag ? { flag } : {}), ...(data !== undefined ? { data } : {}) },
  }));
}

const REASON =
  "behaviour: failing tests: TestOAuthLogin_Redirect (touched units), TestOAuthLogin_Redirect/should_set_pkce_cookie (touched units), TestLo";

/** One ready flag, one held flag and three kinds of scout skips, shaped like trial night 13. */
export function trialNightSpecs(): Spec[] {
  const files = ["a", "b", "c", "d", "e", "f", "g", "h"];
  return [
    ["17:03:00", "system", "run_start", undefined, { target: "grafana-go" }],
    ["17:03:38", "scout", "queue_entry", "readyFlag", { decision: "queued", evidence: ["pkg/a/registry.go:2699", "age 90 days", "owner teamA"] }],
    ["17:03:38", "scout", "queue_entry", "useSessionStorageForRedirection", { decision: "queued", evidence: ["pkg/services/featuremgmt/registry.go:1393", "age 817 days", "owner identityAccessTeam"] }],
    ["17:03:38", "scout", "queue_entry", "ns.one", { decision: "held", holdReason: "flag name not supported (namespaced or unusual)" }],
    ["17:03:38", "scout", "queue_entry", "ns.two", { decision: "held", holdReason: "flag name not supported (namespaced or unusual)" }],
    ["17:03:39", "scout", "queue_entry", "noRead", { decision: "held", holdReason: "baseline not usable: no read site in this repo" }],
    ["17:03:39", "scout", "queue_entry", "prOpen", { decision: "held", holdReason: "pull request already open" }],
    ["17:04:19", "system", "step_start", "readyFlag", { step: "surgeon" }],
    ["17:04:19", "surgeon", "tirion_call", "readyFlag"],
    ["17:05:22", "surgeon", "step_done", "readyFlag", { filesChanged: files, linesRemoved: 34, linesAdded: 1 }],
    ["17:12:05", "court", "pr_opened", "readyFlag", { prNumber: 7, prUrl: "https://github.com/o/r/pull/7" }],
    ["17:15:53", "court", "sonar_result", "readyFlag", { status: "OK", issueKeys: [], timedOut: false }],
    ["17:15:54", "court", "court_verdict", "readyFlag", { outcome: "ready", attempt: 1, failedChecks: [] }],
    ["17:16:30", "system", "step_start", "useSessionStorageForRedirection", { step: "surgeon" }],
    ["17:16:30", "surgeon", "tirion_call", "useSessionStorageForRedirection"],
    ["17:17:56", "surgeon", "tirion_call", "useSessionStorageForRedirection"],
    ["17:25:20", "testMedic", "tirion_call", "useSessionStorageForRedirection"],
    ["17:27:17", "testMedic", "testMedic_summary", "useSessionStorageForRedirection", { summary: "ok" }],
    ["17:35:09", "court", "court_verdict", "useSessionStorageForRedirection", { outcome: "held", attempt: 3, failedChecks: ["behaviour"], reason: REASON }],
    ["17:35:09", "system", "run_summary", undefined, { queued: 2, ready: 1, held: 4 }],
  ];
}

/** A real held reason: the package path does not exist, so no test ran. */
export const SETUP_FAILED_REASON =
  "behaviour: touched units: failed\n# ./test/e2e/suite/serving\nmain module (github.com/cert-manager/cert-manager) does not contain package github.com/cert-manager/cert-manager/test/e2e/suite/serving\nFAIL\t./test/e2e/suite/serving [setup failed]\nFAIL";

/** One plug-pull as the rehearsal log recorded it: a single crash that leaves three recovery events. */
export function rehearsalSpecs(): Spec[] {
  return [
    ["09:00:00", "system", "run_start", undefined, { target: "r" }],
    ["09:00:01", "scout", "queue_entry", "DoneFlag", { decision: "queued" }],
    ["09:00:01", "scout", "queue_entry", "CAInjectorMerging", { decision: "queued" }],
    ["09:01:00", "surgeon", "tirion_call", "DoneFlag"],
    ["09:05:00", "court", "pr_opened", "DoneFlag", { prNumber: 3, prUrl: "https://github.com/o/r/pull/3" }],
    ["09:06:00", "court", "court_verdict", "DoneFlag", { outcome: "ready", attempt: 1, failedChecks: [] }],
    ["09:07:00", "system", "step_start", "CAInjectorMerging", { step: "surgeon" }],
    ["09:10:00", "system", "supervisor_start"],
    ["09:10:01", "system", "supervisor_restart"],
    ["09:10:30", "system", "run_resume"],
    ["09:10:31", "system", "night_repo_start"],
    ["09:10:32", "system", "resume", "CAInjectorMerging", { skipped: ["scout"], resumedAt: "surgeon", loopPass: 1 }],
    ["09:10:33", "system", "step_start", "CAInjectorMerging", { step: "surgeon" }],
    ["09:10:34", "surgeon", "resume", "CAInjectorMerging", { sessionId: "s1" }],
    ["09:15:00", "surgeon", "step_done", "CAInjectorMerging"],
    ["09:20:00", "court", "court_verdict", "CAInjectorMerging", { outcome: "held", attempt: 3, reason: "build broke" }],
    ["09:21:00", "system", "run_summary", undefined, {}],
    ["09:21:01", "system", "night_end", undefined, { reason: "repos_exhausted" }],
  ];
}

export function trialNightLog(): LogLine[] {
  return mk(trialNightSpecs());
}
