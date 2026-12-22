// Night Editor part 1: facts computed only from the run log, never inferred.
import { existsSync, readFileSync } from "node:fs";
import { flagKey, indexRepos } from "../logRepo.ts";
import { isScanFailedEnd } from "../report/endWords.ts";
import type { LogEvent } from "../types.ts";
import { resolveInside } from "../validate.ts";

export interface LogLine {
  event: LogEvent;
  line: number; // 1-based line in the jsonl file
}
export interface Evidence {
  line: number;
}

export interface SendBackFact {
  attempt: number;
  checks: string[];
  sonarKeys: string[];
  line: number;
}

export interface FlagFacts {
  flag: string;
  /** The repo the flag is in; absent when the log never names one. */
  repo?: string;
  outcome: "ready" | "held" | "failed";
  prUrl?: string;
  linesRemoved: number;
  linesAdded: number;
  filesChanged: number;
  retries: number;
  sendBacks: SendBackFact[];
  holdReason?: string;
  costUsd: number;
  durationSec: number;
  tirionSessionIds: string[];
  tirionCalls: number;
  handoffs: { from: string; to: string; line: number }[];
  tirionCallsByRole: Record<string, number>;
  lessonsUsed: number;
  lessonsLearned: number;
  restoredHolds: number;
  evidence: Evidence[];
}

export interface RestartFact {
  at: string;
  skipped: string[];
  resumedAt: string;
  line: number;
  flag?: string;
  evidence: Evidence[];
}

export interface NightFacts {
  flags: FlagFacts[];
  totals: { ready: number; held: number; failed: number; linesRemoved: number; costUsd: number; durationSec: number; evidence: Evidence[] };
  restarts: RestartFact[];
  limitPauses: { count: number; totalWaitSec: number; evidence: Evidence[] };
  queueLeft: { flags: string[]; count: number; evidence: Evidence[] };
  sonar: { sendBacksWithKeys: number; keysFound: string[]; keysFixed: string[] };
  /** From the night_end event of an organic-fill night. */
  nightEnd?: { reason: string; endAtIso: string; reposDone: string[]; reposNotDone: string[]; line: number; message?: string };
}

/** Read a jsonl log keeping 1-based line numbers; blank and unparsable lines are skipped but still counted. */
export function readLogLines(path: string, base: string): LogLine[] {
  const safe = resolveInside(base, path);
  if (!existsSync(safe)) return [];
  const out: LogLine[] = [];
  readFileSync(safe, "utf8")
    .split("\n")
    .forEach((text, i) => {
      if (text.trim() === "") return;
      try {
        out.push({ event: JSON.parse(text) as LogEvent, line: i + 1 });
      } catch { /* half line left by a kill mid-write */ }
    });
  return out;
}

type Data = Record<string, unknown>;
const dataOf = (e: LogEvent): Data => (e.data && typeof e.data === "object" ? (e.data as Data) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const secondsBetween = (a: string, b: string): number => {
  const d = (Date.parse(b) - Date.parse(a)) / 1000;
  return Number.isFinite(d) && d > 0 ? d : 0;
};

function normalize(events: (LogEvent | LogLine)[]): LogLine[] {
  return events.map((e, i) => ("event" in e && typeof e.event === "object" ? (e as LogLine) : { event: e as LogEvent, line: i + 1 }));
}

/** The flag name, with its repo in front when another flag in the list has the same name. */
export function flagLabel(f: FlagFacts, all: FlagFacts[]): string {
  return f.repo && all.some((o) => o.flag === f.flag && o.repo !== f.repo) ? `${f.repo} / ${f.flag}` : f.flag;
}

export function buildFacts(input: (LogEvent | LogLine)[]): NightFacts {
  const lines = normalize(input);
  const index = indexRepos(lines.map((l) => l.event));
  const byFlag = new Map<string, { flag: string; repo: string | null; ls: LogLine[] }>(); // keyed by (repo, flag)
  const queued = new Map<string, { flag: string; line: number }>(); // (repo, flag) -> queue_entry
  const restarts: RestartFact[] = [];
  const pauses = { count: 0, totalWaitSec: 0, evidence: [] as Evidence[] };
  let nightEnd: NightFacts["nightEnd"];

  for (const [i, l] of lines.entries()) {
    const e = l.event;
    const repo = index.repos[i] ?? null;
    const key = e.flag ? flagKey(index.many, repo, e.flag) : "";
    if (e.flag) {
      let group = byFlag.get(key);
      if (!group) byFlag.set(key, (group = { flag: e.flag, repo, ls: [] }));
      group.repo ??= repo;
      group.ls.push(l);
    }
    const d = dataOf(e);
    if (e.event === "night_end" && typeof d.reason === "string" && typeof d.endAtIso === "string") {
      nightEnd = { reason: d.reason, endAtIso: d.endAtIso, reposDone: strings(d.reposDone), reposNotDone: strings(d.reposNotDone), line: l.line, ...(isScanFailedEnd(d.reason, d.message) ? { message: d.message } : {}) };
    }
    if (e.event === "queue_entry" && e.flag && d.decision === "queued") queued.set(key, { flag: e.flag, line: l.line });
    if (e.event === "resume" && Array.isArray(d.skipped) && typeof d.resumedAt === "string") {
      restarts.push({
        at: e.ts,
        skipped: strings(d.skipped),
        resumedAt: d.resumedAt,
        line: l.line,
        ...(e.flag ? { flag: e.flag } : {}),
        evidence: [{ line: l.line }],
      });
    }
    if (e.event === "limit_pause") {
      pauses.count += 1;
      pauses.totalWaitSec += num(d.waitSec);
      pauses.evidence.push({ line: l.line });
    }
  }

  const flags: FlagFacts[] = [];
  const settled = new Set<string>();
  for (const [key, { flag, repo, ls }] of byFlag) {
    let outcome: FlagFacts["outcome"] | undefined;
    let holdReason: string | undefined;
    let prUrl: string | undefined;
    let linesRemoved = 0;
    let linesAdded = 0;
    let filesChanged = 0;
    let costUsd = 0;
    let tirionCalls = 0;
    let lessonsUsed = 0;
    let lessonsLearned = 0;
    let restoredHolds = 0;
    const handoffs: FlagFacts["handoffs"] = [];
    const tirionCallsByRole: Record<string, number> = {};
    const sessions = new Set<string>();
    const sendBacks: SendBackFact[] = [];
    const evidence: Evidence[] = [];
    let failedLine: number | undefined;

    for (const l of ls) {
      const e = l.event;
      const d = dataOf(e);
      costUsd += num(e.costUsd);
      switch (e.event) {
        case "send_back":
          sendBacks.push({ attempt: num(d.attempt), checks: strings(d.failedChecks), sonarKeys: strings(d.sonarIssueKeys), line: l.line });
          break;
        case "court_verdict":
          if (d.outcome === "ready" || d.outcome === "held") {
            outcome = d.outcome;
            if (d.outcome === "held" && typeof d.reason === "string" && d.reason) holdReason = d.reason;
            evidence.push({ line: l.line });
          }
          break;
        case "flag_held":
          outcome = "held";
          if (typeof d.reason === "string") holdReason = d.reason;
          evidence.push({ line: l.line });
          break;
        case "queue_entry":
          if (d.decision === "held") {
            outcome = "held";
            if (typeof d.holdReason === "string") holdReason = d.holdReason;
            evidence.push({ line: l.line });
          }
          break;
        case "pr_opened":
          if (typeof d.prUrl === "string") prUrl = d.prUrl;
          evidence.push({ line: l.line });
          break;
        case "step_failed":
          failedLine = l.line;
          break;
        case "step_result":
        case "step_done": // older logs
          if (typeof d.tirionSessionId === "string") sessions.add(d.tirionSessionId);
          if (typeof d.linesRemoved === "number") {
            linesRemoved = d.linesRemoved;
            linesAdded = num(d.linesAdded);
            filesChanged = Array.isArray(d.filesChanged) ? d.filesChanged.length : 0;
          }
          break;
        case "tirion_prompt":
          tirionCalls += 1;
          lessonsUsed += strings(d.lessons).length;
          break;
        case "lesson_written":
          lessonsLearned += 1;
          break;
        case "tirion_call":
          tirionCallsByRole[e.agent] = (tirionCallsByRole[e.agent] ?? 0) + 1;
          break;
        case "handoff":
          if (typeof d.from === "string" && typeof d.to === "string") handoffs.push({ from: d.from, to: d.to, line: l.line });
          break;
        case "flag_held_restored":
          restoredHolds += 1;
          break;
        case "tirion_retry":
        case "tirion_reply":
          if (typeof d.sessionId === "string") sessions.add(d.sessionId);
          break;
      }
    }

    // A failed step only counts when nothing later settled the flag as ready or held.
    if (!outcome && failedLine !== undefined) {
      outcome = "failed";
      evidence.push({ line: failedLine });
    }
    if (!outcome) continue;

    // Queueing is the scout's decision, not time spent working on the flag.
    const worked = ls.filter((l) => l.event.event !== "queue_entry");
    if (worked.length === 0) worked.push(ls[0]!);
    settled.add(key);
    flags.push({
      flag,
      ...(repo ? { repo } : {}),
      outcome,
      ...(prUrl ? { prUrl } : {}),
      linesRemoved,
      linesAdded,
      filesChanged,
      retries: sendBacks.length,
      sendBacks,
      ...(holdReason ? { holdReason } : {}),
      costUsd,
      durationSec: secondsBetween(worked[0]!.event.ts, worked[worked.length - 1]!.event.ts),
      tirionSessionIds: [...sessions],
      tirionCalls,
      handoffs,
      tirionCallsByRole,
      lessonsUsed,
      lessonsLearned,
      restoredHolds,
      evidence,
    });
  }

  const left = [...queued].filter(([key]) => !settled.has(key)).map(([, q]) => q);
  const count = (o: FlagFacts["outcome"]) => flags.filter((f) => f.outcome === o).length;
  const keysFound = [...new Set(flags.flatMap((f) => f.sendBacks.flatMap((s) => s.sonarKeys)))];
  const keysFixed = [...new Set(flags.filter((f) => f.outcome === "ready").flatMap((f) => f.sendBacks.flatMap((s) => s.sonarKeys)))];
  const sendBacksWithKeys = flags.reduce((n, f) => n + f.sendBacks.filter((s) => s.sonarKeys.length > 0).length, 0);

  return {
    flags,
    totals: {
      ready: count("ready"),
      held: count("held"),
      failed: count("failed"),
      linesRemoved: flags.filter((f) => f.outcome === "ready").reduce((n, f) => n + f.linesRemoved, 0),
      costUsd: lines.reduce((n, l) => n + num(l.event.costUsd), 0),
      durationSec: lines.length ? secondsBetween(lines[0]!.event.ts, lines[lines.length - 1]!.event.ts) : 0,
      evidence: flags.flatMap((f) => f.evidence),
    },
    restarts,
    limitPauses: pauses,
    queueLeft: { flags: left.map((q) => q.flag), count: left.length, evidence: left.map(({ line }) => ({ line })) },
    sonar: { sendBacksWithKeys, keysFound, keysFixed },
    ...(nightEnd ? { nightEnd } : {}),
  };
}
