// Data contracts shared across Sundown (see docs/PLAN.md).

/** A target name from sundown.targets.yml. */
export type Repo = string;

export interface QueueEntry {
  repo: Repo;
  flag: string;
  decision: "queued" | "held";
  evidence: string[]; // links: flag file line, issue, version
  baselineTests: string[]; // tests passing with the flag forced on
  holdReason?: string;
  owner?: string; // suggested reviewer, from Scout (optional)
}

export interface SurgeryResult {
  branch: string; // sundown/<flag>
  tirionSessionId: string;
  filesChanged: string[];
  linesRemoved: number;
  linesAdded: number;
  tirionOk: boolean; // Tirion finished with run_outcome completed
  noChanges?: boolean; // true when the surgeon produced no diff (filesChanged is empty)
}

export interface CourtVerdict {
  outcome: "ready" | "retry" | "held";
  attempt: number; // 1..3
  checks: {
    name: "boundaries" | "build" | "behaviour" | "leftovers" | "flagGone" | "testIntegrity" | "sonar";
    passed: boolean;
    detail: string;
    sonarIssueKeys?: string[];
    skipped?: boolean; // not run because a check it depends on failed; never a pass
    infra?: boolean; // failure is an infrastructure problem, not the surgeon's fault
    sonarStatus?: string; // sonar check only: gate status seen
    timedOut?: boolean; // sonar check only: the wait ran out
    untested?: string[]; // behaviour check only: touched units compiled but with no tests
  }[];
  prUrl?: string;
  reasonForSurgeon?: string;
}

export interface LogEvent {
  ts: string; // ISO time
  runId: string;
  flag?: string;
  agent: "scout" | "surgeon" | "testMedic" | "court" | "nightEditor" | "system";
  event: string; // e.g. step_start, step_done, send_back, resume, skip
  data?: unknown;
  costUsd?: number;
}
