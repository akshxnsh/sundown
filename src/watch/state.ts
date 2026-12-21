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

export interface WatchState {
  runId: string;
  /** The repo being worked on now (from run_start / scout_rank / night_repo_start). */
  repo?: string;
  startedAt?: string;
  endAtIso?: string;
  minHours?: number;
  elapsedSec: number;
  phase?: string;
  current?: { flag?: string; repo?: string; step: string; role: string; since: string };
  /** The flag the Omega graph should show: the last one with crew activity. */
  graphFlag?: string;
  scout?: { repo: string; examined: number; total?: number; queued: number; held: number };
  flags: WatchFlag[];
  timeline: { line: number; ts: string; agent: string; event: string; flag?: string; text: string }[];
  errors: { ts: string; event: string; flag?: string; text: string }[];
  counts: { ready: number; held: number; failed: number; sendBacks: number; tirionCalls: number; limitPauses: number; restarts: number; resumes: number };
  ended?: { reason: string; at: string };
}

type Data = Record<string, unknown>;
type Current = NonNullable<WatchState["current"]>;

interface Ctx {
  state: WatchState;
  flags: Map<string, WatchFlag>;
  open: Map<string, Current>;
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

function flagFor(c: Ctx, name: string): WatchFlag {
  let f = c.flags.get(name);
  if (!f) {
    f = { flag: name, status: "queued", sendBacks: 0 };
    const repo = c.state.scout?.repo || c.state.repo;
    if (repo) f.repo = repo;
    c.flags.set(name, f);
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
  const min = num(d.minHours);
  if (min !== undefined) c.state.minHours = min;
  setRepo(c, str(d.target));
}

function onScoutRank(c: Ctx, _e: LogEvent, d: Data): void {
  setRepo(c, str(d.target));
  const s = scoutFor(c);
  if (Array.isArray(d.flags)) s.total = d.flags.length;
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
  if (f.status !== "ready" && f.status !== "held") f.status = "running";
  f.step = step;
  f.attempt ??= 1;
  f.startedAt ??= e.ts;
  if (step === "courtVerdict" || step === "courtCheck") f.sentBackNow = false;
  const key = `${e.flag}\u0000${step}`;
  if (c.open.has(key)) return false;
  c.open.set(key, { flag: e.flag, step, role: roleName(step), since: e.ts });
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
  return c.open.delete(`${e.flag}\u0000${step}`);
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
  const wasOpen = c.open.delete(`${e.flag}\u0000${step}`);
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

function onQueueEntry(c: Ctx, e: LogEvent, d: Data): void {
  const s = scoutFor(c);
  const repo = str(d.repo);
  if (repo) {
    s.repo = repo;
    c.state.repo = repo;
  }
  s.examined++;
  const total = num(d.total);
  if (total !== undefined) s.total = total;
  const queued = d.decision === "queued";
  if (queued) s.queued++;
  else s.held++;
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  if (s.repo) f.repo = s.repo;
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
  if (reason === "error") addError(c, e, `Night ended with error: ${str(d.message) ?? "unknown"}`);
}

function onRunSummary(c: Ctx, e: LogEvent): void {
  if (c.state.ended) c.open.clear();
  else onEnd(c, e, "run_summary");
}

function onLimitPause(c: Ctx, e: LogEvent, d: Data): void {
  c.state.counts.limitPauses++;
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
    c.state.scout = { repo, examined: 0, queued: 0, held: 0 };
  }
}

function onHandoff(c: Ctx, e: LogEvent, d: Data): void {
  if (e.flag && d.from === "courtVerdict" && d.to === "surgeon") flagFor(c, e.flag).sentBackNow = true;
}

const HANDLERS: Record<string, (c: Ctx, e: LogEvent, d: Data) => void> = {
  run_start: onRunStart,
  scout_rank: onScoutRank,
  send_back: (c, e) => onSendBack(c, e),
  court_verdict: onVerdict,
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
};

function prRef(c: Ctx, flag: string | undefined): string {
  const n = flag ? c.flags.get(flag)?.prNumber : undefined;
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
      return `Court held ${flag}${str(d.reason) ? `: ${str(d.reason)}` : ""}`;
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

/** Plain-sentence text for a timeline line, or undefined to leave the event out. */
function timelineText(e: LogEvent, d: Data, c: Ctx): string | undefined {
  const flag = e.flag ?? "flag";
  const who = roleName(e.agent);
  const role = roleName(stepOf(e, d));
  switch (e.event) {
    case "run_start":
      return `Run started${str(d.target) ? ` on ${str(d.target)}` : ""}`;
    case "scout_rank":
      return `Scout ranked ${Array.isArray(d.flags) ? d.flags.length : "the"} candidate flags in ${str(d.target) ?? c.state.repo ?? "the repo"}`;
    case "step_start": {
      if (isScanStep(stepOf(e, d))) return `Scout started examining candidates in ${str(d.repo) ?? e.flag ?? c.state.repo ?? "the repo"}`;
      const pass = (c.flags.get(flag)?.attempt ?? 1) > 1 ? ` (pass ${c.flags.get(flag)?.attempt})` : "";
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
      return `Court's reason for sending ${flag} back: ${str(d.reason) ?? "not given"}`;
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
      return `${c.flags.get(flag)?.sonar ? "Court updated" : "Court opened"} ${prRef(c, e.flag)} for ${flag}`;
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
    case "supervisor_end":
      return `Supervisor finished (${str(d.reason) ?? "ended"})`;
    case "run_summary":
      return `Run finished: ${num(d.ready) ?? c.state.counts.ready} ready, ${num(d.held) ?? 0} held, ${num(d.send_backs) ?? c.state.counts.sendBacks} send-back${num(d.send_backs) === 1 ? "" : "s"}`;
    case "night_end":
      return `Night ended (${str(d.reason) ?? "ended"})`;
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
  s.counts.ready = s.flags.filter((f) => f.status === "ready").length;
  s.counts.held = s.flags.filter((f) => f.status === "held").length;
  s.counts.failed = s.flags.filter((f) => f.status === "failed").length;
  const start = Date.parse(s.startedAt ?? "");
  const end = s.ended ? Date.parse(s.ended.at) : o.now.getTime();
  s.elapsedSec = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.floor((end - start) / 1000)) : 0;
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
  const keep = applyLifecycle(c, e, d);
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
  };
  const c: Ctx = { state, flags: new Map(), open: new Map() };
  events.forEach((e, i) => {
    try {
      applyEvent(c, e, i + 1);
    } catch {
      // a malformed event never breaks the view
    }
  });
  return finalize(c, { now: o.now, timelineMax: o.timelineMax ?? 200 });
}
