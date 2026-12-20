// Morning Report data: one plain-JSON document derived only from the run log. A value the log does not hold is null.
import type { Lesson } from "../crew/lessons.ts";
import { buildFacts } from "../editor/facts.ts";
import type { FlagFacts, LogLine } from "../editor/facts.ts";

export type NightStatus = "completed" | "completed_with_issues" | "stopped";
export type Outcome = "ready" | "held" | "failed";

export interface TimelineSegment {
  kind: "flag" | "wait" | "gap" | "repoSwitch";
  flag?: string;
  repo?: string;
  outcome?: Outcome;
  startIso: string;
  endIso: string;
  label: string;
}

export interface ReadyItem {
  repo: string | null;
  flag: string;
  prUrl: string | null;
  linesRemoved: number | null;
  filesChanged: number | null;
  tests: string | null;
  court: string | null;
  qualityGate: string | null;
}

export interface HeldItem {
  repo: string | null;
  flag: string;
  outcome: "held" | "failed";
  anchor: string;
  reason: string | null;
  evidence: string[];
  tried: string[];
  openQuestion: string | null;
}

export interface SkippedItem {
  repo: string | null;
  flag: string;
  reason: string;
}

export interface NightJson {
  date: string | null;
  status: NightStatus;
  repos: string[];
  tiles: { durationSec: number | null; flagsProcessed: number; prsReady: number; held: number; interruptionsRecovered: number };
  actions: string[];
  timeline: { startIso: string | null; endIso: string | null; segments: TimelineSegment[] };
  ready: ReadyItem[];
  held: HeldItem[];
  skipped: SkippedItem[];
  quality: { perRepo: { repo: string | null; sonarFound: number | null; sonarFixed: number | null; tests: string | null; gate: string | null }[] };
  knowledge: { text: string; scope: "repo" | "general"; repo?: string }[];
  backlog: { queued: number | null; remaining: string[] };
  metrics: { costUsd: number | null; tirionCalls: number | null; sendBacks: number; limitPauses: number; limitWaitSec: number };
  links: { rawLog: string | null; config: string | null; version: string | null };
}

export interface NightMeta {
  lessons?: Lesson[];
  version?: string;
  configPath?: string;
  rawLog?: string;
  date?: string;
}

type Data = Record<string, unknown>;
const dataOf = (l: LogLine): Data => (l.event.data && typeof l.event.data === "object" ? (l.event.data as Data) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const ms = (ts: string): number => Date.parse(ts);
const TEST_CHECKS = new Set(["build", "behaviour", "testIntegrity"]);

export function slug(flag: string): string {
  const dashed = flag.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start++;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end);
}

/** Placeholder rule, deliberately small so it can be redefined: one action per held flag, then one per ready PR. */
function recommendedActions(held: HeldItem[], ready: ReadyItem[]): string[] {
  return [...held.map((h) => `Decide ${h.flag}: ${h.reason ?? "no reason logged"}`), ...ready.map((r) => `Review ${r.flag}`)];
}

function isInterruption(l: LogLine): boolean {
  if (l.event.event === "supervisor_restart") return true;
  const d = dataOf(l);
  return l.event.event === "resume" && Array.isArray(d.skipped) && typeof d.resumedAt === "string";
}

function failedChecksOf(d: Data): string[] | null {
  if (Array.isArray(d.checks)) {
    return d.checks.flatMap((c) => (c && typeof c === "object" && (c as Data).passed === false && typeof (c as Data).name === "string" ? [(c as Data).name as string] : []));
  }
  if (Array.isArray(d.failedChecks)) return strings(d.failedChecks);
  return null;
}

export function buildNightJson(lines: LogLine[], meta: NightMeta = {}): NightJson {
  const facts = buildFacts(lines);
  const has = (name: string) => lines.some((l) => l.event.event === name);

  // Repo per flag: the repo of the run_start/scout_rank in force when the flag first appears.
  const repos: string[] = [];
  const repoOfFlag = new Map<string, string | null>();
  const segments: TimelineSegment[] = [];
  let current: string | null = null;
  for (const l of lines) {
    const d = dataOf(l);
    if (l.event.event === "run_start" || l.event.event === "scout_rank") {
      const t = str(d.target);
      if (t) {
        if (l.event.event === "run_start" && current !== null && t !== current) {
          segments.push({ kind: "repoSwitch", repo: t, startIso: l.event.ts, endIso: l.event.ts, label: `Switched to ${t}` });
        }
        current = t;
        if (!repos.includes(t)) repos.push(t);
      }
    }
    if (l.event.flag && !repoOfFlag.has(l.event.flag)) repoOfFlag.set(l.event.flag, str(d.repo) ?? current);
  }
  for (const r of [...(facts.nightEnd?.reposDone ?? []), ...(facts.nightEnd?.reposNotDone ?? [])]) if (!repos.includes(r)) repos.push(r);

  const forFlag = (flag: string) => lines.filter((l) => l.event.flag === flag);
  const lastOf = (ls: LogLine[], name: string) => [...ls].reverse().find((l) => l.event.event === name);

  const statsOf = (flag: string): { linesRemoved: number | null; filesChanged: number | null } => {
    const done = forFlag(flag).filter((l) => l.event.event === "step_done" && typeof dataOf(l).linesRemoved === "number");
    const last = done[done.length - 1];
    if (!last) return { linesRemoved: null, filesChanged: null };
    const d = dataOf(last);
    return { linesRemoved: d.linesRemoved as number, filesChanged: Array.isArray(d.filesChanged) ? d.filesChanged.length : null };
  };

  const verdictInfo = (flag: string) => {
    const v = lastOf(forFlag(flag), "court_verdict");
    if (!v) return { court: null, tests: null as string | null, testsOk: null as boolean | null };
    const d = dataOf(v);
    const failed = failedChecksOf(d);
    const bad = failed ? failed.filter((n) => TEST_CHECKS.has(n)) : null;
    return {
      court: str(d.outcome) ? `${d.outcome as string}${typeof d.attempt === "number" ? ` (attempt ${d.attempt})` : ""}` : null,
      tests: bad === null ? null : bad.length === 0 ? "passed" : `failed (${bad.join(", ")})`,
      testsOk: bad === null ? null : bad.length === 0,
    };
  };

  const sonarOf = (flag: string) => {
    const s = lastOf(forFlag(flag), "sonar_result");
    if (!s) return null;
    const d = dataOf(s);
    const status = str(d.status);
    return { gate: status ? (d.timedOut === true ? `${status} (timed out)` : status) : null, ok: status === "OK", keys: strings(d.issueKeys) };
  };

  const ready: ReadyItem[] = facts.flags
    .filter((f) => f.outcome === "ready")
    .map((f) => {
      const v = verdictInfo(f.flag);
      return { repo: repoOfFlag.get(f.flag) ?? null, flag: f.flag, prUrl: f.prUrl ?? null, ...statsOf(f.flag), tests: v.tests, court: v.court, qualityGate: sonarOf(f.flag)?.gate ?? null };
    });

  // A flag held at scouting time never reached the crew: no surgeon/court activity, only the scout's queue entry.
  const reachedCrew = (flag: string): boolean =>
    forFlag(flag).some((l) => {
      const e = l.event;
      if (e.agent === "surgeon" || e.agent === "court") return true;
      if (e.event === "step_failed" || e.event === "court_verdict" || e.event === "send_back" || e.event === "pr_opened") return true;
      return (e.event === "step_start" || e.event === "step_done") && str(dataOf(l).step) !== null && dataOf(l).step !== "scout";
    });
  const isSkipped = (f: FlagFacts): boolean => f.outcome === "held" && !reachedCrew(f.flag);
  const skipped: SkippedItem[] = facts.flags
    .filter(isSkipped)
    .map((f) => ({ repo: repoOfFlag.get(f.flag) ?? null, flag: f.flag, reason: f.holdReason ?? "no reason logged" }));
  const crewFlags = facts.flags.filter((f) => !isSkipped(f));

  const held: HeldItem[] = crewFlags
    .filter((f) => f.outcome !== "ready")
    .map((f) => {
      const ls = forFlag(f.flag);
      const failure = lastOf(ls, "step_failed");
      const fd = failure ? dataOf(failure) : {};
      const reason = f.outcome === "held" ? (f.holdReason ?? null) : (str(fd.error) ?? str(fd.message) ?? str(fd.reason));
      const evidence = [
        ...f.evidence.map((e) => `line ${e.line}`),
        ...ls.filter((l) => l.event.event === "queue_entry").flatMap((l) => strings(dataOf(l).evidence)),
      ];
      const tried = [
        ...f.sendBacks.map((s) => `Send-back ${s.attempt}: failed ${s.checks.length ? s.checks.join(", ") : "checks not recorded"} (line ${s.line})`),
        ...(f.tirionCalls > 0 ? [`Surgeon prompts sent: ${f.tirionCalls}`] : []),
        ...(lastOf(ls, "testMedic_summary") ? ["Test medic ran"] : []),
      ];
      return {
        repo: repoOfFlag.get(f.flag) ?? null,
        flag: f.flag,
        outcome: f.outcome as "held" | "failed",
        anchor: `held-${slug(f.flag)}`,
        reason,
        evidence,
        tried,
        openQuestion: reason ? `Should this flag be retried once "${reason}" is resolved?` : null,
      };
    });

  // Interruptions and the crash gap before each resume.
  const interruptions: number[] = [];
  lines.forEach((l, i) => {
    if (!isInterruption(l)) return;
    interruptions.push(i);
    const prev = lines[i - 1];
    if (prev && ms(l.event.ts) > ms(prev.event.ts)) {
      segments.push({ kind: "gap", startIso: prev.event.ts, endIso: l.event.ts, label: "interrupted → resumed" });
    }
  });

  // Rate-limit waits.
  for (const l of lines) {
    if (l.event.event !== "limit_pause") continue;
    const w = dataOf(l).waitSec;
    if (typeof w !== "number" || !(w > 0)) continue;
    segments.push({ kind: "wait", startIso: l.event.ts, endIso: new Date(ms(l.event.ts) + w * 1000).toISOString(), label: `Rate-limit wait ${w}s` });
  }

  // Flag work spans; flags settled at scouting time (no work events) have no span.
  for (const f of facts.flags) {
    const worked = forFlag(f.flag).filter((l) => l.event.event !== "queue_entry" && l.event.event !== "decision");
    if (worked.length < 2) continue;
    const startIso = worked[0]!.event.ts;
    const endIso = worked[worked.length - 1]!.event.ts;
    if (ms(endIso) <= ms(startIso)) continue;
    const repo = repoOfFlag.get(f.flag);
    segments.push({ kind: "flag", flag: f.flag, ...(repo ? { repo } : {}), outcome: f.outcome, startIso, endIso, label: `${f.flag}: ${f.outcome}` });
  }
  const order = new Map(segments.map((s, i) => [s, i]));
  segments.sort((a, b) => ms(a.startIso) - ms(b.startIso) || order.get(a)! - order.get(b)!);

  // Quality per repo.
  const repoKeys: (string | null)[] = [...new Set(crewFlags.map((f) => repoOfFlag.get(f.flag) ?? null))];
  const perRepo = repoKeys.map((repo) => {
    const fl = crewFlags.filter((f) => (repoOfFlag.get(f.flag) ?? null) === repo);
    const found = new Set<string>();
    const fixed = new Set<string>();
    let sawSonar = false;
    const gates: string[] = [];
    let okTests = 0;
    let badTests = 0;
    for (const f of fl) {
      const s = sonarOf(f.flag);
      const sent = f.sendBacks.flatMap((x) => x.sonarKeys);
      if (s || sent.length) sawSonar = true;
      for (const k of [...sent, ...(s?.keys ?? [])]) found.add(k);
      if (f.outcome === "ready") for (const k of sent) if (!(s?.keys ?? []).includes(k)) fixed.add(k);
      if (s?.gate) gates.push(s.gate);
      const t = verdictInfo(f.flag).testsOk;
      if (t === true) okTests += 1;
      if (t === false) badTests += 1;
    }
    const bad = gates.find((g) => !g.startsWith("OK"));
    return {
      repo,
      sonarFound: sawSonar ? found.size : null,
      sonarFixed: sawSonar ? fixed.size : null,
      tests: okTests + badTests === 0 ? null : `${okTests} passed, ${badTests} failed`,
      gate: gates.length === 0 ? null : (bad ?? "OK"),
    };
  });

  const knowledge = (meta.lessons ?? []).map((l) => {
    const repo = repoOfFlag.get(l.flag);
    return repo ? { text: l.text, scope: "repo" as const, repo } : { text: l.text, scope: "general" as const };
  });

  const anyCost = lines.some((l) => typeof l.event.costUsd === "number");
  const queuedFlags = new Set(lines.filter((l) => l.event.event === "queue_entry" && l.event.flag && dataOf(l).decision === "queued").map((l) => l.event.flag!));
  const hasQueue = lines.some((l) => l.event.event === "queue_entry");
  const issues = held.length > 0 || interruptions.length > 0 || facts.flags.some((f: FlagFacts) => f.sendBacks.length > 0);
  const status: NightStatus = !has("night_end") && !has("run_summary") ? "stopped" : issues ? "completed_with_issues" : "completed";
  const first = lines[0]?.event.ts ?? null;
  const last = lines[lines.length - 1]?.event.ts ?? null;

  return {
    date: meta.date ?? (first ? first.slice(0, 10) : null),
    status,
    repos,
    tiles: {
      durationSec: lines.length ? facts.totals.durationSec : null,
      flagsProcessed: crewFlags.length,
      prsReady: facts.totals.ready,
      held: held.length,
      interruptionsRecovered: interruptions.length,
    },
    actions: recommendedActions(held, ready),
    timeline: { startIso: first, endIso: last, segments },
    ready,
    held,
    skipped,
    quality: { perRepo },
    knowledge,
    backlog: { queued: hasQueue ? queuedFlags.size : null, remaining: facts.queueLeft.flags },
    metrics: {
      costUsd: anyCost ? facts.totals.costUsd : null,
      tirionCalls: lines.length ? lines.filter((l) => l.event.event === "tirion_call").length : null,
      sendBacks: facts.flags.reduce((n, f) => n + f.sendBacks.length, 0),
      limitPauses: facts.limitPauses.count,
      limitWaitSec: facts.limitPauses.totalWaitSec,
    },
    links: { rawLog: meta.rawLog ?? null, config: meta.configPath ?? null, version: meta.version ?? null },
  };
}
