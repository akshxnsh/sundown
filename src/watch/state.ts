import { flagKey, indexRepos } from "../logRepo.ts";
import { isScanFailedEnd, nightEndWords } from "../report/endWords.ts";
import type { LogEvent } from "../types.ts";

export interface WatchSonar {
  /** "waiting" until SonarQube answers, then its quality gate status (OK, ERROR, ...). */
  status: string;
  issues?: number;
  timedOut?: boolean;
}

export interface WatchFlag {
  flag: string;
  repo?: string;
  status: "queued" | "running" | "ready" | "held" | "failed";
  step?: string;
  attempt?: number;
  prUrl?: string;
  prNumber?: number;
  sonar?: WatchSonar;
  sendBacks: number;
  /** True from a Court send-back until Court looks at the flag again. */
  sentBackNow?: boolean;
  startedAt?: string;
  endedAt?: string;
  reason?: string;
}

/** One recovery of the run process, read from the log. */
export interface WatchCrash {
  downAt: string;
  downSource: "supervisor" | "last_event";
  /** null while the worker is still down. */
  backAt: string | null;
  downSec: number | null;
  stepsRepeated: number;
  stepsInterrupted: number;
  /** null when the worker logged no skipped-steps list after coming back. */
  stepsSkipped: number | null;
  repeated: string[];
}

export interface WatchState {
  runId: string;
  /** The repo being worked on now (from run_start / scout_rank / night_repo_start). */
  repo?: string;
  startedAt?: string;
  endAtIso?: string;
  elapsedSec: number;
  phase?: string;
  current?: { flag?: string; repo?: string; step: string; role: string; since: string };
  /** The flag the Omega graph should show: the last one with crew activity. */
  graphFlag?: string;
  /** The repo of graphFlag, set only when the log names more than one repo. */
  graphRepo?: string;
  scout?: { repo: string; examined: number; total?: number; queued: number; held: number };
  flags: WatchFlag[];
  timeline: { line: number; ts: string; agent: string; event: string; flag?: string; text: string }[];
  errors: { ts: string; event: string; flag?: string; text: string }[];
  counts: { ready: number; held: number; failed: number; sendBacks: number; tirionCalls: number; limitPauses: number; restarts: number; resumes: number };
  ended?: { reason: string; at: string };
  /** The night_end reason, kept when a later supervisor_end replaces `ended`. */
  nightEndReason?: string;
  /** Set only when the night ended with repos it could not scan. */
  status?: "completed_with_issues";
  totals: { hoursRunning: number; prsReady: number; flagsHeld: number; sendBacks: number; crashesSurvived: number };
  crashes: WatchCrash[];
  /** One plain sentence on what is happening now. */
  story: { text: string; ts?: string };
  /** The supervisor's last attempt to publish the report. */
  publish?: { ok: boolean; at: string; reason?: string };
}

type Data = Record<string, unknown>;
type Current = NonNullable<WatchState["current"]>;

interface Ctx {
  state: WatchState;
  /** True when the log names more than one repo, so a flag is known by (repo, flag). */
  many: boolean;
  /** The repo of the event being applied. */
  eventRepo: string | null;
  /** Keyed by flagKey. */
  flags: Map<string, WatchFlag>;
  open: Map<string, Current>;
  /** The latest limit_pause, until Tirion or a step is active again. */
  limitPause?: { ts: string; waitSec?: number };
  /** The night_end message, kept beside nightEndReason. */
  nightEndMessage?: string;
  crash: CrashTracker;
  /** Scan counts of repos the night has moved away from, by repo. */
  scans: Map<string, NonNullable<WatchState["scout"]>>;
  /** Per scan count, each examined flag and whether it was queued, so a redone candidate counts once. */
  examined: Map<NonNullable<WatchState["scout"]>, Map<string, boolean>>;
}

interface CrashTracker {
  /** Step keys (flagOrRepo, step, send-back pass) that have a step_done or step_failed. */
  finished: Set<string>;
  /** Step keys started and not finished. */
  inflight: Set<string>;
  /** flagOrRepo + step -> the key its step_start got, so a done after a send_back closes the same pass. */
  started: Map<string, string>;
  /** ts of the last event that is neither supervisor_* nor run_resume. */
  lastEventTs?: string;
  /** ts of the first supervisor_restart since the last non-supervisor event. */
  downSince?: string;
  /** The recovery whose steps are being counted: what was finished or in flight when it came back. */
  window?: { episode: WatchCrash; finished: Set<string>; inflight: Set<string>; repeated: Set<string>; interrupted: Set<string> };
}

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/;

const ROLE_NAMES: Record<string, string> = {
  scout: "Scout",
  surgeon: "Surgeon",
  testMedic: "Test Medic",
  court: "Court",
  courtCheck: "Court",
  courtVerdict: "Court",
  report: "Night Editor",
  nightEditor: "Night Editor",
  system: "Sundown",
};

function dataOf(e: LogEvent): Data {
  const d: unknown = e.data;
  return d !== null && typeof d === "object" && !Array.isArray(d) ? (d as Data) : {};
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function roleName(step: string): string {
  if (step.startsWith("examine-")) return "Scout";
  return ROLE_NAMES[step] ?? step;
}

function stepOf(e: LogEvent, d: Data): string {
  return str(d.step) ?? str(d.name) ?? str(e.agent) ?? "unknown";
}

/** Scout's examine-NNN steps scan a repo; older logs put the repo name in the flag slot. */
function isScanStep(step: string): boolean {
  return step.startsWith("examine-");
}

/** The key of a flag named by the event being applied. */
function keyOf(c: Ctx, name: string): string {
  return flagKey(c.many, c.eventRepo, name);
}

function flagFor(c: Ctx, name: string): WatchFlag {
  const key = keyOf(c, name);
  let f = c.flags.get(key);
  if (!f) {
    f = { flag: name, status: "queued", sendBacks: 0 };
    const repo = c.many ? c.eventRepo : c.state.scout?.repo || c.state.repo;
    if (repo) f.repo = repo;
    c.flags.set(key, f);
  }
  return f;
}

function keepPrUrl(f: WatchFlag, d: Data): void {
  const url = str(d.prUrl);
  const m = url ? PR_URL.exec(url) : null;
  if (url && m) {
    f.prUrl = url;
    f.prNumber ??= Number(m[1]);
  }
  const n = num(d.prNumber);
  if (n !== undefined) f.prNumber = n;
}

function names(v: unknown): string {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").join(", ") : "";
}

function fmtMs(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function addError(c: Ctx, e: LogEvent, text: string): void {
  c.state.errors.push({ ts: e.ts, event: e.event, ...(e.flag ? { flag: e.flag } : {}), text });
}

function setRepo(c: Ctx, repo: string | undefined): void {
  if (!repo) return;
  c.state.repo = repo;
  if (c.state.scout && !c.state.scout.repo) c.state.scout.repo = repo;
}

function scoutFor(c: Ctx): NonNullable<WatchState["scout"]> {
  return (c.state.scout ??= { repo: c.state.repo ?? "", examined: 0, queued: 0, held: 0 });
}

function onRunStart(c: Ctx, e: LogEvent, d: Data): void {
  c.state.startedAt = e.ts;
  const end = str(d.endAtIso);
  if (end) c.state.endAtIso = end;
  setRepo(c, str(d.target));
}

/** All ranked candidates. Older logs only list the top 10, so a full list there means the total is unknown. */
function rankTotal(d: Data): number | undefined {
  return num(d.total) ?? (Array.isArray(d.flags) && d.flags.length < 10 ? d.flags.length : undefined);
}

function onScoutRank(c: Ctx, _e: LogEvent, d: Data): void {
  setRepo(c, str(d.target));
  const s = scoutFor(c);
  const total = rankTotal(d);
  if (total !== undefined) s.total = total;
}

// Step events: the Omega worker writes one step_start/step_done per step; older logs also had the agent's own
// copy. A start for a step already open, or a done for a step not open, is that copy: it adds no line.

/** Returns true when this is a new start (not a duplicate). */
function onStepStart(c: Ctx, e: LogEvent, d: Data): boolean {
  const step = stepOf(e, d);
  if (isScanStep(step)) {
    const repo = str(d.repo) ?? e.flag ?? c.state.repo ?? "";
    setRepo(c, repo);
    scoutFor(c);
    const key = `${repo}\u0000${step}`;
    if (c.open.has(key)) return false;
    c.open.set(key, { repo, step, role: "Scout", since: e.ts });
    return true;
  }
  if (!e.flag) return true;
  const f = flagFor(c, e.flag);
  c.state.graphFlag = e.flag;
  if (c.many && c.eventRepo) c.state.graphRepo = c.eventRepo;
  else delete c.state.graphRepo;
  if (f.status !== "ready" && f.status !== "held") f.status = "running";
  f.step = step;
  f.attempt ??= 1;
  f.startedAt ??= e.ts;
  if (step === "courtVerdict" || step === "courtCheck") f.sentBackNow = false;
  const key = `${keyOf(c, e.flag)}\u0000${step}`;
  if (c.open.has(key)) return false;
  c.open.set(key, { flag: e.flag, ...(c.many && c.eventRepo ? { repo: c.eventRepo } : {}), step, role: roleName(step), since: e.ts });
  return true;
}

/** Returns true when this closes an open step (not a duplicate). */
function onStepDone(c: Ctx, e: LogEvent, d: Data): boolean {
  const step = stepOf(e, d);
  if (isScanStep(step)) {
    c.open.delete(`${str(d.repo) ?? e.flag ?? c.state.repo ?? ""}\u0000${step}`);
    return false; // the Scout box shows scan progress; one line per candidate would flood the timeline
  }
  if (!e.flag) return true;
  keepPrUrl(flagFor(c, e.flag), d);
  return c.open.delete(`${keyOf(c, e.flag)}\u0000${step}`);
}

function onStepFailed(c: Ctx, e: LogEvent, d: Data): boolean {
  const step = stepOf(e, d);
  const why = str(d.error) ?? str(d.reason) ?? "failed";
  if (isScanStep(step)) {
    c.open.delete(`${str(d.repo) ?? e.flag ?? c.state.repo ?? ""}\u0000${step}`);
    addError(c, e, `Scout failed while examining ${str(d.repo) ?? e.flag ?? "the repo"}: ${why}`);
    return true;
  }
  if (!e.flag) {
    addError(c, e, `${roleName(step)} failed: ${why}`);
    return true;
  }
  const wasOpen = c.open.delete(`${keyOf(c, e.flag)}\u0000${step}`);
  const f = flagFor(c, e.flag);
  f.status = "failed";
  f.endedAt = e.ts;
  if (!wasOpen && f.reason) return false; // the worker's copy of a failure the agent already reported
  f.reason = why;
  addError(c, e, `${roleName(step)} failed on ${e.flag}: ${why}`);
  return true;
}

function onSendBack(c: Ctx, e: LogEvent): void {
  c.state.counts.sendBacks++;
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  f.sendBacks++;
  f.attempt = f.sendBacks + 1;
  f.sentBackNow = true;
}

function onVerdict(c: Ctx, e: LogEvent, d: Data): void {
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  keepPrUrl(f, d);
  const reason = str(d.reason);
  if (d.outcome === "retry") {
    addError(c, e, `Court sent ${e.flag} back for pass ${(num(d.attempt) ?? f.sendBacks) + 1}: ${reason ?? (names(d.failedChecks) || "checks failed")}`);
    return;
  }
  if (d.outcome !== "ready" && d.outcome !== "held") return;
  f.status = d.outcome;
  f.endedAt = e.ts;
  f.sentBackNow = false;
  if (reason) f.reason = reason;
  if (d.outcome === "held") addError(c, e, `Court held ${e.flag}: ${reason ?? (names(d.failedChecks) || "no reason given")}`);
}

function onFlagHeld(c: Ctx, e: LogEvent, d: Data): void {
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  f.status = "held";
  f.endedAt = e.ts;
  f.sentBackNow = false;
  const reason = str(d.reason);
  if (reason) f.reason = reason;
  if (f.sonar?.status === "waiting") delete f.sonar;
  for (const [key, step] of c.open) {
    if (key === `${keyOf(c, e.flag)}\u0000${step.step}`) c.open.delete(key);
  }
}

function onRetryFlag(c: Ctx, e: LogEvent): void {
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  f.status = "queued";
  delete f.reason;
  delete f.endedAt;
}

function onQueueEntry(c: Ctx, e: LogEvent, d: Data): void {
  const s = scoutFor(c);
  const repo = str(d.repo);
  if (repo) {
    s.repo = repo;
    c.state.repo = repo;
  }
  const total = num(d.total);
  if (total !== undefined) s.total = total;
  const queued = d.decision === "queued";
  if (e.flag) {
    const seen = c.examined.get(s) ?? new Map<string, boolean>();
    c.examined.set(s, seen);
    const before = seen.get(keyOf(c, e.flag));
    seen.set(keyOf(c, e.flag), queued);
    // a redone candidate replaces its earlier result
    if (before !== undefined) {
      s.examined--;
      if (before) s.queued--;
      else s.held--;
    }
  }
  s.examined++;
  if (queued) s.queued++;
  else s.held++;
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  if (!c.many && s.repo) f.repo = s.repo;
  if (!queued) {
    f.status = "held";
    const why = str(d.holdReason);
    if (why) f.reason = why;
    addError(c, e, `Scout held ${e.flag}: ${why ?? "no reason given"}`);
  }
}

function onSonarWait(c: Ctx, e: LogEvent): void {
  if (e.flag) flagFor(c, e.flag).sonar = { status: "waiting" };
}

function onSonarResult(c: Ctx, e: LogEvent, d: Data): void {
  if (!e.flag) return;
  const issues = Array.isArray(d.issueKeys) ? d.issueKeys.length : num(d.issues);
  const timedOut = d.timedOut === true;
  flagFor(c, e.flag).sonar = { status: str(d.status) ?? (timedOut ? "timed out" : "unknown"), ...(issues !== undefined ? { issues } : {}), ...(timedOut ? { timedOut } : {}) };
}

function onTirionRetry(c: Ctx, e: LogEvent, d: Data): void {
  const code = num(d.exitCode);
  addError(c, e, `Tirion retried${e.flag ? ` on ${e.flag}` : ""} (attempt ${num(d.attempt) ?? "?"}): the last try ${code !== undefined ? `exited with code ${code}` : "failed"}`);
}

function onEnd(c: Ctx, e: LogEvent, reason: string): void {
  c.open.clear();
  c.state.ended = { reason, at: e.ts };
}

function onNightEnd(c: Ctx, e: LogEvent, d: Data): void {
  const reason = str(d.reason) ?? "ended";
  onEnd(c, e, reason);
  c.state.nightEndReason = reason;
  c.nightEndMessage = str(d.message);
  if (isScanFailedEnd(reason, d.message)) c.state.status = "completed_with_issues";
  else delete c.state.status;
  if (reason === "error") addError(c, e, `Night ended with error: ${str(d.message) ?? "unknown"}`);
}

function onNightRepoFailed(c: Ctx, e: LogEvent, d: Data): void {
  addError(c, e, `Could not scan ${str(d.repo) ?? "a repo"}: ${str(d.error) ?? "unknown error"}`);
}

function onRunSummary(c: Ctx, e: LogEvent): void {
  if (c.state.ended) c.open.clear();
  else onEnd(c, e, "run_summary");
}

function onLimitPause(c: Ctx, e: LogEvent, d: Data): void {
  c.state.counts.limitPauses++;
  c.limitPause = { ts: e.ts, waitSec: num(d.waitSec) };
  addError(c, e, `Usage limit pause${num(d.waitSec) !== undefined ? ` (${num(d.waitSec)}s)` : ""}`);
}

function onTirionLimited(c: Ctx, e: LogEvent, d: Data): void {
  addError(c, e, `Tirion limited: ${str(d.line) ?? "usage limit"}`);
}

function onHeartbeat(c: Ctx, _e: LogEvent, d: Data): void {
  const phase = str(d.phase) ?? str(d.state) ?? str(d.status);
  if (phase) c.state.phase = phase;
}

function onNightRepoStart(c: Ctx, _e: LogEvent, d: Data): void {
  const repo = str(d.repo);
  if (repo) {
    c.state.repo = repo;
    // a resumed or revisited repo keeps its counts: its saved candidate list is not ranked again
    const prev = c.state.scout;
    if (prev?.repo) c.scans.set(prev.repo, prev);
    c.state.scout = c.scans.get(repo) ?? { repo, examined: 0, queued: 0, held: 0 };
  }
}

function onHandoff(c: Ctx, e: LogEvent, d: Data): void {
  if (e.flag && d.from === "courtVerdict" && d.to === "surgeon") flagFor(c, e.flag).sentBackNow = true;
}

function onPublish(c: Ctx, e: LogEvent, d: Data): void {
  if (typeof d.ok !== "boolean") return;
  const reason = str(d.reason);
  c.state.publish = { ok: d.ok, at: e.ts, ...(reason ? { reason } : {}) };
}

const HANDLERS: Record<string, (c: Ctx, e: LogEvent, d: Data) => void> = {
  run_start: onRunStart,
  scout_rank: onScoutRank,
  send_back: (c, e) => onSendBack(c, e),
  court_verdict: onVerdict,
  flag_held: onFlagHeld,
  flag_held_restored: onFlagHeld,
  retry_flag: (c, e) => onRetryFlag(c, e),
  queue_entry: onQueueEntry,
  sonar_wait: (c, e) => onSonarWait(c, e),
  sonar_result: onSonarResult,
  tirion_retry: onTirionRetry,
  handoff: onHandoff,
  night_end: onNightEnd,
  supervisor_end: (c, e) => onEnd(c, e, "supervisor_end"),
  run_summary: (c, e) => onRunSummary(c, e),
  limit_pause: onLimitPause,
  tirion_limited: onTirionLimited,
  supervisor_restart: (c) => void c.state.counts.restarts++,
  run_resume: (c) => void c.state.counts.restarts++,
  // the worker's resume (picked an Omega run up from its checkpoint); agents also log a Tirion session "resume"
  resume: (c, e, d) => {
    if (e.agent === "system" && str(d.resumedAt)) c.state.counts.resumes++;
  },
  tirion_call: (c) => void c.state.counts.tirionCalls++,
  heartbeat: onHeartbeat,
  night_repo_start: onNightRepoStart,
  night_repo_failed: onNightRepoFailed,
  supervisor_publish: onPublish,
};

/** Records that the run process came back, and starts counting what it does again. */
function onRecovery(c: Ctx, backAt: string): void {
  const t = c.crash;
  t.window = undefined;
  const downAt = t.downSince ?? t.lastEventTs;
  if (downAt === undefined) return;
  const ms = Date.parse(backAt) - Date.parse(downAt);
  const episode: WatchCrash = {
    downAt,
    downSource: t.downSince !== undefined ? "supervisor" : "last_event",
    backAt,
    downSec: Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : null,
    stepsRepeated: 0,
    stepsInterrupted: 0,
    stepsSkipped: null,
    repeated: [],
  };
  c.state.crashes.push(episode);
  t.window = { episode, finished: new Set(t.finished), inflight: new Set(t.inflight), repeated: new Set(), interrupted: new Set() };
}

function trackStep(c: Ctx, e: LogEvent, d: Data): void {
  const t = c.crash;
  const step = stepOf(e, d);
  const scan = isScanStep(step);
  const who = scan ? (str(d.repo) ?? e.flag ?? c.state.repo ?? "") : e.flag;
  if (who === undefined) return;
  const id = scan ? who : keyOf(c, who);
  const base = `${id}\u0000${step}`;
  const current = `${base}\u0000${scan ? 0 : (c.flags.get(id)?.sendBacks ?? 0)}`;
  if (e.event !== "step_start") {
    const key = t.started.get(base) ?? current;
    t.finished.add(key);
    t.inflight.delete(key);
    return;
  }
  t.started.set(base, current);
  if (!t.finished.has(current)) t.inflight.add(current);
  const w = t.window;
  if (!w) return;
  if (w.finished.has(current) && !w.repeated.has(current)) {
    w.repeated.add(current);
    w.episode.stepsRepeated = w.repeated.size;
    if (w.episode.repeated.length < 10) w.episode.repeated.push(`${who}: ${step}`);
  }
  if (w.inflight.has(current)) {
    w.interrupted.add(current);
    w.episode.stepsInterrupted = w.interrupted.size;
  }
}

function trackCrash(c: Ctx, e: LogEvent, d: Data): void {
  const t = c.crash;
  if (e.event.startsWith("supervisor_")) {
    if (e.event === "supervisor_restart") t.downSince ??= e.ts;
    return;
  }
  if (e.event === "run_resume") {
    if (e.agent === "system") onRecovery(c, e.ts);
  } else {
    t.lastEventTs = e.ts;
    if (e.event === "step_start" || e.event === "step_done" || e.event === "step_failed") trackStep(c, e, d);
    else if (e.event === "resume" && e.agent === "system" && Array.isArray(d.skipped) && t.window) {
      t.window.episode.stepsSkipped = (t.window.episode.stepsSkipped ?? 0) + d.skipped.length;
    }
  }
  t.downSince = undefined;
}

function storyStep(s: WatchState, cur: Current): string {
  if (!cur.flag) {
    const total = s.scout?.total;
    const done = s.scout?.examined ?? 0;
    const progress = total !== undefined && done <= total ? ` (${done} of ${total} done)` : "";
    return `Scout is examining candidates in ${cur.repo ?? "the repo"}${progress}`;
  }
  const flag = cur.flag;
  const sentences: Record<string, string> = {
    surgeon: `Surgeon is rewriting ${flag}`,
    testMedic: `Test Medic is fixing the tests for ${flag}`,
    courtCheck: `Court is running its checks on ${flag}`,
    courtVerdict: `Court is reviewing ${flag}`,
    report: `Night Editor is writing up ${flag}`,
    scout: `Scout is looking at ${flag}`,
  };
  const f = s.flags.find((x) => x.flag === flag && (!cur.repo || x.repo === cur.repo));
  const where = f?.repo ? ` in ${f.repo}` : "";
  const pass = f && (f.sentBackNow || (f.attempt ?? 1) > 1) ? ` (pass ${f.attempt ?? 1}, after a Court send-back)` : "";
  return `${sentences[cur.step] ?? `${cur.role} is working on ${flag}`}${where}${pass}`;
}

function limitText(p: NonNullable<Ctx["limitPause"]>, now: Date): string {
  const ms = Date.parse(p.ts) + (p.waitSec ?? NaN) * 1000 - now.getTime();
  const left = Number.isFinite(ms) ? ` (about ${Math.max(0, Math.ceil(ms / 60_000))} min left)` : "";
  return `Waiting for the Claude usage limit${left}`;
}

function storyOf(c: Ctx, now: Date): WatchState["story"] {
  const s = c.state;
  if (s.ended) {
    const { ready, held } = s.counts;
    const { reason } = s.ended;
    const totals = `${ready} PR${ready === 1 ? "" : "s"} ready, ${held} held.`;
    const words = nightEndWords(s.nightEndReason ?? reason, c.nightEndMessage);
    if (words) return { text: `The night is over. ${words}. ${totals}` };
    const lead = reason === "run_summary" || reason === "supervisor_end" ? "The run is over" : `The night is over (${reason.replaceAll("_", " ")})`;
    return { text: `${lead}: ${totals}` };
  }
  if (c.limitPause) return { text: limitText(c.limitPause, now), ts: c.limitPause.ts };
  if (s.current) return { text: storyStep(s, s.current), ts: s.current.since };
  const f = s.flags.find((x) => x.flag === s.graphFlag && (!s.graphRepo || x.repo === s.graphRepo));
  if (f?.sonar?.status === "waiting") return { text: `Waiting for SonarQube on ${f.prNumber !== undefined ? `PR #${f.prNumber}` : `the PR for ${f.flag}`}` };
  const last = s.timeline.at(-1);
  return last ? { text: last.text, ts: last.ts } : { text: "Waiting for the run to start" };
}

function prRef(c: Ctx, flag: string | undefined): string {
  const n = flag ? c.flags.get(keyOf(c, flag))?.prNumber : undefined;
  return n !== undefined ? `PR #${n}` : `the PR for ${flag ?? "this flag"}`;
}

function sonarText(d: Data, pr: string): string {
  const issues = Array.isArray(d.issueKeys) ? d.issueKeys.length : num(d.issues);
  const count = issues === undefined ? "" : `, ${issues} open issue${issues === 1 ? "" : "s"}`;
  if (d.timedOut === true) return `SonarQube did not answer in time on ${pr}`;
  const gate = d.status === "OK" ? "quality gate passed" : d.status === "ERROR" ? "quality gate failed" : `quality gate ${str(d.status) ?? "unknown"}`;
  return `SonarQube on ${pr}: ${gate}${count}`;
}

function verdictText(flag: string, d: Data): string {
  switch (d.outcome) {
    case "ready":
      return `Court approved ${flag}: ready to merge`;
    case "held":
      return `Court held ${flag}${shortReason(d.reason) ? `: ${shortReason(d.reason)}` : ""}`;
    case "retry":
      return `Court asked for another pass on ${flag}${names(d.failedChecks) ? ` (failed: ${names(d.failedChecks)})` : ""}`;
    default:
      return `Court verdict for ${flag}: ${str(d.outcome) ?? "unknown"}`;
  }
}

function restartText(d: Data): string {
  const code = num(d.exitCode);
  const sig = str(d.signal);
  const how = code !== undefined ? `exit ${code}` : sig ? `signal ${sig}` : "exit unknown";
  const wait = num(d.backoffSec);
  return `Worker down (${how}), restarting${wait !== undefined ? ` in ${wait}s` : ""}${num(d.attempt) !== undefined ? ` (attempt ${num(d.attempt)})` : ""}`;
}

function humanize(event: string): string {
  const t = event.replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** The first non-empty line of a reason, cut to 160 chars, so test output never floods the timeline. */
function shortReason(v: unknown): string | undefined {
  const line = str(v)?.split(/[\r\n]+/).map((l) => l.trim()).find((l) => l !== "");
  return line !== undefined && line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

/** Plain-sentence text for a timeline line, or undefined to leave the event out. */
function timelineText(e: LogEvent, d: Data, c: Ctx): string | undefined {
  const flag = e.flag ?? "flag";
  const who = roleName(e.agent);
  const role = roleName(stepOf(e, d));
  switch (e.event) {
    case "run_start":
      return `Run started${str(d.target) ? ` on ${str(d.target)}` : ""}`;
    case "scout_rank":
      return `Scout ranked ${rankTotal(d) ?? "the"} candidate flags in ${str(d.target) ?? c.state.repo ?? "the repo"}`;
    case "step_start": {
      if (isScanStep(stepOf(e, d))) return `Scout started examining candidates in ${str(d.repo) ?? e.flag ?? c.state.repo ?? "the repo"}`;
      const attempt = c.flags.get(keyOf(c, flag))?.attempt ?? 1;
      const pass = attempt > 1 ? ` (pass ${attempt})` : "";
      return `${role} started on ${flag}${pass}`;
    }
    case "step_done":
      return `${role} finished on ${flag}`;
    case "step_failed":
      return `${role} failed on ${flag}`;
    case "work_start":
      return undefined; // detail of the step_start line just before it
    case "step_result": {
      const files = Array.isArray(d.filesChanged) ? d.filesChanged.length : undefined;
      if (d.noChanges === true) return `${who} found nothing to change on ${flag}`;
      if (files === undefined) return undefined;
      return `${who} changed ${files} file${files === 1 ? "" : "s"} on ${flag} (−${num(d.linesRemoved) ?? 0} / +${num(d.linesAdded) ?? 0} lines)`;
    }
    case "decision":
      return `Scout looked at ${flag}: ${d.decision === "remove" ? "safe to remove" : "hold"}${str(d.reason) ? ` (${str(d.reason)})` : ""}`;
    case "queue_entry":
      return `Scout ${d.decision === "queued" ? "queued" : "held"} ${flag}`;
    case "send_back": {
      const checks = names(d.failedChecks);
      return `Court sent ${flag} back to Surgeon${checks ? `: ${checks}` : ""}`;
    }
    case "send_back_reason":
      return `Court's reason for sending ${flag} back: ${shortReason(d.reason) ?? "not given"}`;
    case "lesson_written":
      return `Court saved a lesson about ${str(d.check) ?? "this check"} from ${flag}`;
    case "lessons_used": {
      const n = num(d.count) ?? 0;
      return n === 0 ? `${who} found no past lessons for ${flag}` : `${who} used ${n} past lesson${n === 1 ? "" : "s"} for ${flag}`;
    }
    case "court_verdict":
      return verdictText(flag, d);
    case "handoff":
      return `${str(d.label) ?? `${roleName(str(d.from) ?? "?")} hands over to ${roleName(str(d.to) ?? "?")}`}${e.flag ? ` (${e.flag})` : ""}`;
    case "tirion_call":
      return `${who} called Tirion for ${flag}`;
    case "tirion_prompt":
      return `${who} gave Tirion its instructions for ${flag}`;
    case "tirion_retry":
      return `Tirion's try on ${flag} failed${num(d.exitCode) !== undefined ? ` (exit code ${num(d.exitCode)})` : ""}; retrying (attempt ${num(d.attempt) ?? "?"})`;
    case "tirion_reply": {
      const took = num(d.durationMs);
      const code = num(d.exitCode);
      return code !== undefined && code !== 0
        ? `Tirion's reply on ${flag} failed (exit code ${code})`
        : `Tirion replied on ${flag}${took !== undefined ? ` after ${fmtMs(took)}` : ""}`;
    }
    case "push":
      return `Court pushed the ${flag} branch${(num(d.attempt) ?? 1) > 1 ? ` (pass ${num(d.attempt)})` : ""}`;
    case "pr_opened":
      return `${c.flags.get(keyOf(c, flag))?.sonar ? "Court updated" : "Court opened"} ${prRef(c, e.flag)} for ${flag}`;
    case "sonar_wait":
      return `Waiting for SonarQube on ${prRef(c, e.flag)}`;
    case "sonar_result":
      return sonarText(d, prRef(c, e.flag));
    case "report":
      return `Night Editor wrote up ${flag}${str(d.outcome) ? ` (${str(d.outcome)})` : ""}`;
    case "heartbeat":
      return `Still working: ${c.state.phase ?? "alive"}`;
    case "resume":
      return e.agent === "system"
        ? `Picked ${e.flag ?? str(d.repo) ?? "the run"} up after a restart at ${roleName(str(d.resumedAt) ?? "?")}`
        : `${who} resumed its Tirion session for ${flag}`;
    case "run_resume":
      return "Run resumed after a restart";
    case "supervisor_restart":
      return restartText(d);
    case "supervisor_start": // written late, at restart time, so it would read as a second start
    case "night_repo_start": // the run_start / run_resume / night_end lines already say these
    case "night_repo_done":
      return undefined;
    case "testMedic_summary":
      return `Test Medic wrote its summary for ${flag}`;
    case "supervisor_publish":
      return d.ok === true ? "Morning Report published" : "Publishing the Morning Report failed";
    case "supervisor_archive":
      return d.ok === true ? "Night log archived" : "Archiving the night log failed";
    case "supervisor_end": {
      const restarts = num(d.restarts) ?? 0;
      return `Night supervisor finished${restarts > 0 ? ` (${restarts} restart${restarts === 1 ? "" : "s"})` : ""}`;
    }
    case "run_summary":
      return `Run finished: ${num(d.ready) ?? c.state.counts.ready} ready, ${num(d.held) ?? 0} held, ${num(d.send_backs) ?? c.state.counts.sendBacks} send-back${num(d.send_backs) === 1 ? "" : "s"}`;
    case "night_end":
    {
      const words = nightEndWords(str(d.reason) ?? "", d.message);
      return words ? `Night ended: ${words}` : `Night ended (${str(d.reason) ?? "ended"})`;
    }
    case "limit_pause":
      return `Paused for the usage limit${num(d.waitSec) !== undefined ? ` (${num(d.waitSec)}s)` : ""}`;
    default:
      return `${humanize(e.event)}${e.flag ? ` (${e.flag})` : ""}`;
  }
}

function finalize(c: Ctx, o: { now: Date; timelineMax: number }): WatchState {
  const s = c.state;
  s.flags = [...c.flags.values()];
  const open = [...c.open.values()];
  const cur = open[open.length - 1];
  if (cur) s.current = cur;
  if (s.ended) {
    // a step opened after the end (a resumed run) is still live
    const live = new Set(open.map((x) => (x.flag === undefined ? undefined : flagKey(c.many, x.repo, x.flag))));
    for (const [key, f] of c.flags) {
      if (f.status !== "running" || live.has(key)) continue;
      f.status = "queued";
      f.reason = "not finished when the run ended";
      f.sentBackNow = false;
    }
  }
  s.counts.ready = s.flags.filter((f) => f.status === "ready").length;
  s.counts.held = s.flags.filter((f) => f.status === "held").length;
  s.counts.failed = s.flags.filter((f) => f.status === "failed").length;
  const start = Date.parse(s.startedAt ?? "");
  const end = s.ended ? Date.parse(s.ended.at) : o.now.getTime();
  s.elapsedSec = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.floor((end - start) / 1000)) : 0;
  const down = c.crash.downSince;
  if (down !== undefined) {
    s.crashes.push({ downAt: down, downSource: "supervisor", backAt: null, downSec: null, stepsRepeated: 0, stepsInterrupted: 0, stepsSkipped: null, repeated: [] });
  }
  s.totals = {
    hoursRunning: Math.round(s.elapsedSec / 360) / 10,
    prsReady: s.counts.ready,
    flagsHeld: s.counts.held,
    sendBacks: s.counts.sendBacks,
    crashesSurvived: s.crashes.filter((x) => x.backAt !== null).length,
  };
  // before the timeline is cut, so timelineMax never changes the story
  s.story = storyOf(c, o.now);
  s.timeline = s.timeline.slice(-Math.max(0, o.timelineMax));
  return s;
}

/** Applies lifecycle handlers; returns false when the event is a duplicate or scan noise that gets no timeline line. */
function applyLifecycle(c: Ctx, e: LogEvent, d: Data): boolean {
  switch (e.event) {
    case "step_start":
      // a scan gets one line when it starts, not one per candidate
      return onStepStart(c, e, d) && (!isScanStep(stepOf(e, d)) || stepOf(e, d) === "examine-000");
    case "step_done":
      return onStepDone(c, e, d);
    case "step_failed":
      return onStepFailed(c, e, d);
    default:
      HANDLERS[e.event]?.(c, e, d);
      return true;
  }
}

function applyEvent(c: Ctx, e: LogEvent, line: number): void {
  const d = dataOf(e);
  c.state.startedAt ??= str(e.ts);
  if (e.event === "tirion_prompt" || e.event === "tirion_reply" || e.event === "step_start") c.limitPause = undefined;
  const keep = applyLifecycle(c, e, d);
  trackCrash(c, e, d);
  if (e.flag && e.event !== "step_done" && e.event !== "court_verdict" && !isScanStep(stepOf(e, d))) keepPrUrl(flagFor(c, e.flag), d);
  const text = keep ? timelineText(e, d, c) : undefined;
  if (text === undefined) return;
  c.state.timeline.push({ line, ts: e.ts, agent: e.agent, event: e.event, ...(e.flag ? { flag: e.flag } : {}), text });
}

/** Pure one-pass reducer from a run's log events to the live-view state; never throws on odd data. */
export function reduceEvents(events: LogEvent[], o: { runId: string; now: Date; timelineMax?: number }): WatchState {
  const state: WatchState = {
    runId: o.runId,
    elapsedSec: 0,
    flags: [],
    timeline: [],
    errors: [],
    counts: { ready: 0, held: 0, failed: 0, sendBacks: 0, tirionCalls: 0, limitPauses: 0, restarts: 0, resumes: 0 },
    totals: { hoursRunning: 0, prsReady: 0, flagsHeld: 0, sendBacks: 0, crashesSurvived: 0 },
    crashes: [],
    story: { text: "Waiting for the run to start" },
  };
  const index = indexRepos(events);
  const c: Ctx = { state, many: index.many, eventRepo: null, flags: new Map(), open: new Map(), crash: { finished: new Set(), inflight: new Set(), started: new Map() }, scans: new Map(), examined: new Map() };
  events.forEach((e, i) => {
    try {
      c.eventRepo = index.repos[i] ?? null;
      applyEvent(c, e, i + 1);
    } catch {
      // a malformed event never breaks the view
    }
  });
  return finalize(c, { now: o.now, timelineMax: o.timelineMax ?? 200 });
}
