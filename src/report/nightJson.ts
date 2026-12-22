// Morning Report data: one plain-JSON document derived only from the run log. A value the log does not hold is null.
import { buildFacts } from "../editor/facts.ts";
import type { FlagFacts, LogLine } from "../editor/facts.ts";
import { flagKey, indexRepos } from "../logRepo.ts";
import type { RepoIndex } from "../logRepo.ts";
import { isScanFailedEnd } from "./endWords.ts";

export type NightStatus = "completed" | "completed_with_issues" | "stopped";
export type Outcome = "ready" | "held" | "failed";

export interface FlagDetails {
  ageDays: number | null;
  owner: string | null;
  definedAt: string | null;
  line: number | null;
}

export interface NightFlag {
  index: number;
  repo: string | null;
  flag: string;
  slug: string;
  outcome: Outcome;
  prUrl: string | null;
  prNumber: number | null;
  prLine: number | null;
  /** Whether Sundown closed the held PR, from the last "report" event; null when not recorded. */
  prClosed: boolean | null;
  linesRemoved: number | null;
  filesChanged: number | null;
  tests: "passed" | "failed" | null;
  /** Touched units that were only compiled because they have no tests; absent when there are none. */
  untested?: string[];
  sendBacks: number;
  verdictLine: number | null;
  sonar: { gate: "passed" | "failed" | null; newIssues: number | null };
  details: FlagDetails;
  startIso: string | null;
  endIso: string | null;
  holdReason: string | null;
  holdKey: string | null;
  holdRest: string | null;
  reasonLine: number | null;
  failingTests: string[];
  failingTruncated: boolean;
  surgeonPrompts: number;
  testMedicRan: boolean;
}

export interface SkippedItem {
  repo: string | null;
  flag: string;
  reason: string;
}

export interface Span {
  startIso: string;
  endIso: string;
}

export interface NightJson {
  date: string | null;
  status: NightStatus;
  repos: string[];
  tiles: { durationSec: number | null; flagsWorked: number; prsReady: number; held: number; skipped: number; interruptions: number };
  startIso: string | null;
  endIso: string | null;
  flags: NightFlag[];
  gaps: Span[];
  waits: (Span & { waitSec: number })[];
  repoSwitches: { repo: string; atIso: string }[];
  skipped: SkippedItem[];
  run: {
    queued: number | null;
    left: number | null;
    tirionCalls: number | null;
    sendBacks: number;
    limitPauses: number;
    limitWaitSec: number;
    costUsd: number | null;
    endReason: string | null;
    /** Set only when some repo could not be scanned; replaces the fixed words for endReason. */
    endMessage?: string;
  };
  links: { rawLog: string | null; config: string | null; version: string | null; commit: string | null; repoUrl: string | null };
}

export interface NightMeta {
  version?: string;
  commit?: string;
  repoUrl?: string;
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
const UNITS_SUFFIX = "(touched units)";
const FAILING_MARK = "failing tests:";

/** Fixed wording for hold reasons that do not name a failing test; the raw reason is the fallback. */
const REASON_PHRASES: [prefix: string, key: string][] = [
  ["behaviour", "Tests fail when the flag is removed"],
  ["testIntegrity", "The test-integrity check fails"],
  ["build", "The build fails when the flag is removed"],
  ["sonar", "The SonarQube quality gate fails"],
];

/** Go output meaning the tests never ran: a package or build could not be set up. */
const NOT_RUN_MARKS = ["does not contain package", "no required module provides package", "[setup failed]", "[build failed]"];
const couldNotRun = (reason: string): boolean =>
  reason.startsWith("behaviour") && !reason.includes("--- FAIL:") && NOT_RUN_MARKS.some((m) => reason.includes(m));

export function slug(flag: string): string {
  const dashed = flag.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start++;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end);
}

/** Test names listed after "failing tests:"; a trailing fragment without the closing ")" is dropped and flagged. */
export function parseFailingTests(reason: string | null): { tests: string[]; truncated: boolean } {
  const at = reason === null ? -1 : reason.indexOf(FAILING_MARK);
  if (reason === null || at < 0) return { tests: [], truncated: false };
  const parts = reason.slice(at + FAILING_MARK.length).split(",").map((s) => s.trim()).filter((s) => s !== "");
  const complete = parts.filter((p) => p.endsWith(")"));
  const truncated = complete.length > 0 && !parts[parts.length - 1]!.endsWith(")");
  const source = complete.length > 0 ? complete : parts;
  const tests = source.map((p) => (p.endsWith(UNITS_SUFFIX) ? p.slice(0, -UNITS_SUFFIX.length).trim() : p));
  return { tests, truncated };
}

function wordOf(w: string, i: number): string {
  const word = /^[A-Z][a-z0-9]*$/.test(w) ? w.toLowerCase() : w;
  return i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

/** "TestOAuthLogin_Redirect/sub" becomes "OAuth login redirect". */
export function testWords(name: string): string {
  const top = name.split("/")[0] ?? name;
  const body = top.startsWith("Test") && top.length > 4 ? top.slice(4) : top;
  return body.split(/(?<=[a-z0-9])(?=[A-Z])|_+/).filter((w) => w !== "").map((w, i) => wordOf(w, i)).join(" ");
}

export function holdPhrase(reason: string | null, firstTest: string | null): { key: string; rest: string } {
  if (firstTest) return { key: `${testWords(firstTest)} tests fail`, rest: " when the flag is removed." };
  if (reason === null) return { key: "No reason was recorded", rest: "." };
  if (couldNotRun(reason)) return { key: "Tests could not be run", rest: "." };
  const hit = REASON_PHRASES.find(([prefix]) => reason.startsWith(prefix));
  return hit ? { key: hit[1], rest: "." } : { key: reason, rest: "" };
}

function parseDetails(ls: LogLine[]): FlagDetails {
  const entry = ls.find((l) => l.event.event === "queue_entry");
  const out: FlagDetails = { ageDays: null, owner: null, definedAt: null, line: entry ? entry.line : null };
  if (!entry) return out;
  for (const e of strings(dataOf(entry).evidence)) {
    const age = /^age (\d+) days?$/.exec(e);
    const owner = /^owner (\S+)$/.exec(e);
    if (age) out.ageDays = Number(age[1]);
    else if (owner) out.owner = owner[1]!;
    else if (/^\S+:\d+$/.test(e)) out.definedAt = e;
  }
  return out;
}

function isSkipResume(l: LogLine): boolean {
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

const lastOf = (ls: LogLine[], name: string): LogLine | undefined => [...ls].reverse().find((l) => l.event.event === name);

function statsOf(ls: LogLine[]): { linesRemoved: number | null; filesChanged: number | null } {
  const done = ls.filter((l) => (l.event.event === "step_result" || l.event.event === "step_done") && typeof dataOf(l).linesRemoved === "number");
  const last = done[done.length - 1];
  if (!last) return { linesRemoved: null, filesChanged: null };
  const d = dataOf(last);
  return { linesRemoved: d.linesRemoved as number, filesChanged: Array.isArray(d.filesChanged) ? d.filesChanged.length : null };
}

function testsOf(ls: LogLine[]): "passed" | "failed" | null {
  const v = lastOf(ls, "court_verdict");
  const failed = v ? failedChecksOf(dataOf(v)) : null;
  if (failed === null) return null;
  return failed.some((n) => TEST_CHECKS.has(n)) ? "failed" : "passed";
}

function sonarOf(ls: LogLine[]): NightFlag["sonar"] {
  const s = lastOf(ls, "sonar_result");
  if (!s) return { gate: null, newIssues: null };
  const d = dataOf(s);
  const status = str(d.status);
  const gate = status === null || d.timedOut === true ? null : status === "OK" ? "passed" : "failed";
  return { gate, newIssues: Array.isArray(d.issueKeys) ? strings(d.issueKeys).length : null };
}

function spanOf(ls: LogLine[]): { startIso: string | null; endIso: string | null } {
  const worked = ls.filter((l) => l.event.event !== "queue_entry" && l.event.event !== "decision");
  if (worked.length === 0) return { startIso: null, endIso: null };
  return { startIso: worked[0]!.event.ts, endIso: worked[worked.length - 1]!.event.ts };
}

function reasonOf(f: FlagFacts, ls: LogLine[]): string | null {
  if (f.outcome === "held") return f.holdReason ?? null;
  const failure = lastOf(ls, "step_failed");
  const fd = failure ? dataOf(failure) : {};
  return str(fd.error) ?? str(fd.message) ?? str(fd.reason);
}

function prNumberOf(ls: LogLine[], url: string | null): number | null {
  const ev = lastOf(ls, "pr_opened");
  const n = ev ? dataOf(ev).prNumber : undefined;
  if (typeof n === "number") return n;
  const m = url === null ? null : /\/pull\/(\d+)/.exec(url);
  return m ? Number(m[1]) : null;
}

function prClosedOf(ls: LogLine[]): boolean | null {
  const report = lastOf(ls, "report");
  const closed = report ? dataOf(report).closed : undefined;
  return typeof closed === "boolean" ? closed : null;
}

function holdFields(f: FlagFacts, ls: LogLine[]) {
  if (f.outcome === "ready") {
    return { holdReason: null, holdKey: null, holdRest: null, reasonLine: null, failingTests: [] as string[], failingTruncated: false };
  }
  const reason = reasonOf(f, ls);
  const failing = parseFailingTests(reason);
  const phrase = holdPhrase(reason, failing.tests[0] ?? null);
  const at = lastOf(ls, "court_verdict") ?? lastOf(ls, "step_failed");
  return { holdReason: reason, holdKey: phrase.key, holdRest: phrase.rest, reasonLine: at ? at.line : null, failingTests: failing.tests, failingTruncated: failing.truncated };
}

function buildFlag(f: FlagFacts, ls: LogLine[], flagSlug: string): Omit<NightFlag, "index"> {
  const prUrl = f.prUrl ?? null;
  const pr = lastOf(ls, "pr_opened");
  const verdict = lastOf(ls, "court_verdict");
  const untested = verdict ? strings(dataOf(verdict).untested) : [];
  return {
    repo: f.repo ?? null,
    flag: f.flag,
    slug: flagSlug,
    outcome: f.outcome,
    prUrl,
    prNumber: prUrl === null && !pr ? null : prNumberOf(ls, prUrl),
    prLine: pr ? pr.line : null,
    prClosed: prClosedOf(ls),
    ...statsOf(ls),
    tests: testsOf(ls),
    ...(untested.length ? { untested } : {}),
    sendBacks: f.sendBacks.length,
    verdictLine: verdict ? verdict.line : null,
    sonar: sonarOf(ls),
    details: parseDetails(ls),
    ...spanOf(ls),
    ...holdFields(f, ls),
    surgeonPrompts: ls.filter((l) => l.event.agent === "surgeon" && l.event.event === "tirion_call").length,
    testMedicRan: ls.some((l) => l.event.event === "testMedic_summary" || (l.event.agent === "testMedic" && l.event.event === "tirion_call")),
  };
}

interface RepoScan {
  repos: string[];
  switches: { repo: string; atIso: string }[];
}

function scanRepos(lines: LogLine[]): RepoScan {
  const repos: string[] = [];
  const switches: RepoScan["switches"] = [];
  let current: string | null = null;
  for (const l of lines) {
    const d = dataOf(l);
    const t = l.event.event === "run_start" || l.event.event === "scout_rank" ? str(d.target) : null;
    if (t) {
      if (l.event.event === "run_start" && current !== null && t !== current) switches.push({ repo: t, atIso: l.event.ts });
      current = t;
      if (!repos.includes(t)) repos.push(t);
    }
  }
  return { repos, switches };
}

/** One slug per flag. A name found in two repos gets the repo in its slug, so slugs and page anchors stay unique. */
function slugsOf(flags: FlagFacts[]): Map<FlagFacts, string> {
  const shared = (f: FlagFacts) => flags.some((o) => o !== f && o.flag === f.flag);
  const out = new Map(flags.filter((f) => !shared(f)).map((f) => [f, slug(f.flag)]));
  const used = new Set(out.values());
  for (const f of flags.filter(shared)) {
    const base = slug(`${f.repo ?? ""} ${f.flag}`);
    let s = base;
    for (let n = 2; used.has(s); n++) s = `${base}-${n}`;
    used.add(s);
    out.set(f, s);
  }
  return out;
}

// A flag held at scouting time never reached the crew: no surgeon/court activity, only the scout's queue entry.
function reachedCrew(ls: LogLine[]): boolean {
  return ls.some((l) => {
    const e = l.event;
    if (e.agent === "surgeon" || e.agent === "court") return true;
    if (e.event === "step_failed" || e.event === "court_verdict" || e.event === "send_back" || e.event === "pr_opened") return true;
    return (e.event === "step_start" || e.event === "step_done") && str(dataOf(l).step) !== null && dataOf(l).step !== "scout";
  });
}

/** One recovery from a crash, however many resume markers it logged. */
interface Episode {
  at: number;
  restart?: LogLine;
  runResume?: LogLine;
  resume?: LogLine;
}

function episodesOf(lines: LogLine[]): Episode[] {
  const episodes: Episode[] = [];
  let open: Episode | null = null;
  const start = (e: Episode) => {
    episodes.push(e);
    open = e;
  };
  lines.forEach((l, at) => {
    const name = l.event.event;
    if (name === "step_done") open = null;
    else if (name === "supervisor_restart") start({ at, restart: l });
    else if (name === "run_resume") {
      if (open?.restart && !open.runResume) open.runResume = l;
      else start({ at, runResume: l });
    } else if (isSkipResume(l)) {
      if (open) open.resume ??= l;
      else start({ at, resume: l });
    }
  });
  return episodes;
}

function interruptionGaps(lines: LogLine[]): { count: number; gaps: Span[] } {
  const gaps: Span[] = [];
  const episodes = episodesOf(lines);
  for (const e of episodes) {
    const prev = lines.slice(0, e.at).findLast((l) => !l.event.event.startsWith("supervisor_"));
    const back = (e.runResume ?? e.resume ?? e.restart)!.event.ts;
    if (prev && ms(back) > ms(prev.event.ts)) gaps.push({ startIso: prev.event.ts, endIso: back });
  }
  return { count: episodes.length, gaps };
}

function rateWaits(lines: LogLine[]): NightJson["waits"] {
  const waits: NightJson["waits"] = [];
  for (const l of lines) {
    const w = dataOf(l).waitSec;
    if (l.event.event !== "limit_pause" || typeof w !== "number" || !(w > 0)) continue;
    waits.push({ startIso: l.event.ts, endIso: new Date(ms(l.event.ts) + w * 1000).toISOString(), waitSec: w });
  }
  return waits;
}

function statusOf(lines: LogLine[], issues: boolean): NightStatus {
  const has = (name: string) => lines.some((l) => l.event.event === name);
  const ends = lines.filter((l) => l.event.event === "night_end");
  const lastReason = ends.length > 0 ? dataOf(ends[ends.length - 1]!).reason : undefined;
  if (lastReason === "error" || lastReason === "stopped") return "stopped";
  if (!has("night_end") && !has("run_summary")) return "stopped";
  return issues ? "completed_with_issues" : "completed";
}

function runOf(lines: LogLine[], index: RepoIndex, facts: ReturnType<typeof buildFacts>, sendBacks: number): NightJson["run"] {
  const queuedFlags = new Set<string>();
  lines.forEach((l, i) => {
    if (l.event.event === "queue_entry" && l.event.flag && dataOf(l).decision === "queued") queuedFlags.add(flagKey(index.many, index.repos[i], l.event.flag));
  });
  const hasQueue = lines.some((l) => l.event.event === "queue_entry");
  return {
    queued: hasQueue ? queuedFlags.size : null,
    left: hasQueue ? facts.queueLeft.flags.length : null,
    tirionCalls: lines.length ? lines.filter((l) => l.event.event === "tirion_call").length : null,
    sendBacks,
    limitPauses: facts.limitPauses.count,
    limitWaitSec: facts.limitPauses.totalWaitSec,
    costUsd: lines.some((l) => typeof l.event.costUsd === "number") ? facts.totals.costUsd : null,
    endReason: facts.nightEnd ? facts.nightEnd.reason : null,
    ...(facts.nightEnd?.message !== undefined ? { endMessage: facts.nightEnd.message } : {}),
  };
}

export function buildNightJson(lines: LogLine[], meta: NightMeta = {}): NightJson {
  const facts = buildFacts(lines);
  const scan = scanRepos(lines);
  const repos = [...scan.repos];
  for (const r of [...(facts.nightEnd?.reposDone ?? []), ...(facts.nightEnd?.reposNotDone ?? [])]) if (!repos.includes(r)) repos.push(r);

  const index = indexRepos(lines.map((l) => l.event));
  const forFlag = (f: FlagFacts) => {
    const key = flagKey(index.many, f.repo, f.flag);
    return lines.filter((l, i) => l.event.flag !== undefined && flagKey(index.many, index.repos[i], l.event.flag) === key);
  };
  const slugs = slugsOf(facts.flags);
  const skippedFacts = facts.flags.filter((f) => f.outcome === "held" && !reachedCrew(forFlag(f)));
  const skipped: SkippedItem[] = skippedFacts.map((f) => ({ repo: f.repo ?? null, flag: f.flag, reason: f.holdReason ?? "no reason logged" }));
  const worked = facts.flags.filter((f) => !skippedFacts.includes(f)).map((f) => buildFlag(f, forFlag(f), slugs.get(f)!));
  worked.sort((a, b) => (a.startIso === null ? Infinity : ms(a.startIso)) - (b.startIso === null ? Infinity : ms(b.startIso)));
  const flags: NightFlag[] = worked.map((w, i) => ({ index: i + 1, ...w }));

  const { count, gaps } = interruptionGaps(lines);
  const sendBacks = facts.flags.reduce((n, f) => n + f.sendBacks.length, 0);
  const first = lines[0]?.event.ts ?? null;
  const last = lines[lines.length - 1]?.event.ts ?? null;
  const heldCount = flags.filter((f) => f.outcome !== "ready").length;

  return {
    date: meta.date ?? (first ? first.slice(0, 10) : null),
    status: statusOf(lines, heldCount > 0 || count > 0 || isScanFailedEnd(facts.nightEnd?.reason, facts.nightEnd?.message)),
    repos,
    tiles: {
      durationSec: lines.length ? facts.totals.durationSec : null,
      flagsWorked: flags.length,
      prsReady: flags.length - heldCount,
      held: heldCount,
      skipped: skipped.length,
      interruptions: count,
    },
    startIso: first,
    endIso: last,
    flags,
    gaps,
    waits: rateWaits(lines),
    repoSwitches: scan.switches,
    skipped,
    run: runOf(lines, index, facts, sendBacks),
    links: { rawLog: meta.rawLog ?? null, config: meta.configPath ?? null, version: meta.version ?? null, commit: meta.commit ?? null, repoUrl: meta.repoUrl ?? null },
  };
}
