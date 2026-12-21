import type { LogEvent } from "../types.ts";

export interface WatchFlag {
  flag: string;
  repo?: string;
  status: "queued" | "running" | "ready" | "held" | "failed";
  step?: string;
  attempt?: number;
  prUrl?: string;
  sendBacks: number;
  startedAt?: string;
  endedAt?: string;
  reason?: string;
}

export interface WatchState {
  runId: string;
  startedAt?: string;
  endAtIso?: string;
  minHours?: number;
  elapsedSec: number;
  phase?: string;
  current?: { flag: string; step: string; role: string; since: string };
  scout?: { repo: string; examined: number; total?: number; queued: number; held: number };
  flags: WatchFlag[];
  timeline: { line: number; ts: string; agent: string; event: string; flag?: string; text: string }[];
  errors: { ts: string; event: string; flag?: string; text: string }[];
  counts: { ready: number; held: number; failed: number; sendBacks: number; tirionCalls: number; limitPauses: number; restarts: number };
  ended?: { reason: string; at: string };
}

type Data = Record<string, unknown>;
type Current = NonNullable<WatchState["current"]>;

interface Ctx {
  state: WatchState;
  flags: Map<string, WatchFlag>;
  open: Map<string, Current>;
}

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

const ROLE_NAMES: Record<string, string> = {
  scout: "Scout",
  surgeon: "Surgeon",
  testMedic: "Test Medic",
  court: "Court",
  courtCheck: "Court",
  courtVerdict: "Court",
  report: "Night Editor",
  nightEditor: "Night Editor",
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

function flagFor(c: Ctx, name: string): WatchFlag {
  let f = c.flags.get(name);
  if (!f) {
    f = { flag: name, status: "queued", sendBacks: 0 };
    c.flags.set(name, f);
  }
  return f;
}

function keepPrUrl(f: WatchFlag, d: Data): void {
  const url = str(d.prUrl);
  if (url && PR_URL.test(url)) f.prUrl = url;
}

function names(v: unknown): string {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").join(", ") : "";
}

function addError(c: Ctx, e: LogEvent, text: string): void {
  c.state.errors.push({ ts: e.ts, event: e.event, ...(e.flag ? { flag: e.flag } : {}), text });
}

function onRunStart(c: Ctx, e: LogEvent, d: Data): void {
  c.state.startedAt = e.ts;
  const end = str(d.endAtIso);
  if (end) c.state.endAtIso = end;
  const min = num(d.minHours);
  if (min !== undefined) c.state.minHours = min;
}

function onStepStart(c: Ctx, e: LogEvent, d: Data): void {
  const step = stepOf(e, d);
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  if (f.status !== "ready" && f.status !== "held") f.status = "running";
  f.step = step;
  f.attempt ??= 1;
  f.startedAt ??= e.ts;
  c.open.set(`${e.flag}\u0000${step}`, { flag: e.flag, step, role: roleName(step), since: e.ts });
}

function onStepDone(c: Ctx, e: LogEvent, d: Data): void {
  if (e.flag) c.open.delete(`${e.flag}\u0000${stepOf(e, d)}`);
  if (e.flag) keepPrUrl(flagFor(c, e.flag), d);
}

function onStepFailed(c: Ctx, e: LogEvent, d: Data): void {
  const step = stepOf(e, d);
  const why = str(d.error) ?? str(d.reason) ?? "failed";
  if (e.flag) {
    c.open.delete(`${e.flag}\u0000${step}`);
    const f = flagFor(c, e.flag);
    f.status = "failed";
    f.reason = why;
    f.endedAt = e.ts;
  }
  addError(c, e, `${roleName(step)} failed${e.flag ? ` on ${e.flag}` : ""}: ${why}`);
}

function onSendBack(c: Ctx, e: LogEvent): void {
  c.state.counts.sendBacks++;
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  f.sendBacks++;
  f.attempt = f.sendBacks + 1;
}

function onVerdict(c: Ctx, e: LogEvent, d: Data): void {
  if (!e.flag) return;
  const f = flagFor(c, e.flag);
  keepPrUrl(f, d);
  if (d.outcome !== "ready" && d.outcome !== "held") return;
  f.status = d.outcome;
  f.endedAt = e.ts;
  const reason = str(d.reason);
  if (reason) f.reason = reason;
}

function onQueueEntry(c: Ctx, e: LogEvent, d: Data): void {
  const s = (c.state.scout ??= { repo: "", examined: 0, queued: 0, held: 0 });
  s.repo = str(d.repo) ?? s.repo;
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
  }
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

function onRestart(c: Ctx): void {
  c.state.counts.restarts++;
}

function onTirionCall(c: Ctx): void {
  c.state.counts.tirionCalls++;
}

function onHeartbeat(c: Ctx, _e: LogEvent, d: Data): void {
  const phase = str(d.phase) ?? str(d.state) ?? str(d.status);
  if (phase) c.state.phase = phase;
}

function onNightRepoStart(c: Ctx, _e: LogEvent, d: Data): void {
  const repo = str(d.repo);
  if (repo) c.state.scout = { repo, examined: 0, queued: 0, held: 0 };
}

function onAnyPr(c: Ctx, e: LogEvent, d: Data): void {
  if (e.flag) keepPrUrl(flagFor(c, e.flag), d);
}

const HANDLERS: Record<string, (c: Ctx, e: LogEvent, d: Data) => void> = {
  run_start: onRunStart,
  step_start: onStepStart,
  step_done: onStepDone,
  step_failed: onStepFailed,
  send_back: (c, e) => onSendBack(c, e),
  court_verdict: onVerdict,
  queue_entry: onQueueEntry,
  night_end: onNightEnd,
  run_summary: (c, e) => onRunSummary(c, e),
  limit_pause: onLimitPause,
  tirion_limited: onTirionLimited,
  supervisor_restart: (c) => onRestart(c),
  run_resume: (c) => onRestart(c),
  tirion_call: (c) => onTirionCall(c),
  heartbeat: onHeartbeat,
  night_repo_start: onNightRepoStart,
};

function timelineText(e: LogEvent, d: Data, c: Ctx): string {
  const flag = e.flag ?? "flag";
  const role = roleName(stepOf(e, d));
  switch (e.event) {
    case "step_start": {
      const pass = (c.flags.get(flag)?.attempt ?? 1) > 1 ? ` (pass ${c.flags.get(flag)?.attempt})` : "";
      return `${role} started on ${flag}${pass}`;
    }
    case "step_done":
      return `${role} finished on ${flag}`;
    case "step_failed":
      return `${role} failed on ${flag}`;
    case "send_back": {
      const checks = names(d.failedChecks);
      return `Court sent ${flag} back${checks ? `: ${checks}` : ""}`;
    }
    case "court_verdict":
      return `Court verdict for ${flag}: ${str(d.outcome) ?? "unknown"}`;
    case "handoff":
      return `Handoff: ${roleName(str(d.from) ?? "?")} -> ${roleName(str(d.to) ?? "?")}`;
    case "tirion_call":
      return `Tirion call (${e.agent})`;
    case "heartbeat":
      return `Heartbeat: ${c.state.phase ?? "alive"}`;
    case "queue_entry":
      return `Scout ${d.decision === "queued" ? "queued" : "held"} ${flag}`;
    default:
      return e.event;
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

function applyEvent(c: Ctx, e: LogEvent, line: number): void {
  const d = dataOf(e);
  c.state.startedAt ??= str(e.ts);
  HANDLERS[e.event]?.(c, e, d);
  if (e.event !== "step_done" && e.event !== "court_verdict") onAnyPr(c, e, d);
  c.state.timeline.push({
    line,
    ts: e.ts,
    agent: e.agent,
    event: e.event,
    ...(e.flag ? { flag: e.flag } : {}),
    text: timelineText(e, d, c),
  });
}

/** Pure one-pass reducer from a run's log events to the live-view state; never throws on odd data. */
export function reduceEvents(events: LogEvent[], o: { runId: string; now: Date; timelineMax?: number }): WatchState {
  const state: WatchState = {
    runId: o.runId,
    elapsedSec: 0,
    flags: [],
    timeline: [],
    errors: [],
    counts: { ready: 0, held: 0, failed: 0, sendBacks: 0, tirionCalls: 0, limitPauses: 0, restarts: 0 },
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
