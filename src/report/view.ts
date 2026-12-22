// Turns night.json into the plain data the fixed report template is filled from. All class names, widths and wording come from here.
import { nightEndWords } from "./endWords.ts";
import type { NightFlag, NightJson, Outcome } from "./nightJson.ts";
import { normalizeRepoUrl } from "./repoUrl.ts";

export const LOG_PAGE = "log.html";
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const CONFIG_PATH = /^[A-Za-z0-9_.\-/]+$/;

export interface Part {
  cls: string;
  text: string;
  href: string;
  link: boolean;
  plain: boolean;
}

export interface Row {
  label: string;
  rowCls: string;
  parts: Part[];
  items: { text: string }[];
  hasItems: boolean;
  tail: Part[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NOT_RECORDED = "Not recorded";
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 240, 480];
const MIN_BAR_PCT = 0.8;
const MAX_TICKS = 5;

const STATUS: Record<Outcome, { cls: string; label: string }> = {
  ready: { cls: "ok", label: "PR ready" },
  held: { cls: "warn", label: "Held" },
  failed: { cls: "bad", label: "Failed" },
};

const SKIP_WORDS: Record<string, string> = {
  "baseline not usable: no read site in this repo": "No code in this repo reads the flag, so there is no test to check the removal against",
  "flag name not supported (namespaced or unusual)": "Flag name format not supported yet (namespaced or unusual)",
  "pull request already open": "A pull request for the flag is already open",
};

export function isHttps(u: string): boolean {
  try {
    return new URL(u).protocol === "https:";
  } catch {
    return false;
  }
}

/** An https URL, or a plain relative path made only of safe characters. */
export function safeHref(h: string): string | null {
  if (isHttps(h)) return h;
  return /^[A-Za-z0-9_.\-/#]+$/.test(h) ? h : null;
}

export function hms(sec: number | null): string {
  if (sec === null) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m ${Math.floor(sec % 60)}s` : `${Math.floor(sec)}s`;
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
const count = (n: number, one: string, many: string): string => `${n} ${plural(n, one, many)}`;

const part = (text: string, cls = ""): Part => ({ cls, text, href: "", link: false, plain: true });
const ref = (text: string, href: string | null): Part => (href === null ? part(text) : { cls: "", text, href, link: true, plain: false });

function chip(raw: string | null, line: number | null): Part[] {
  const base = raw === null ? null : safeHref(raw);
  if (base === null) return [];
  return [{ cls: "chip", text: line === null ? "log ↗" : `log L${line}`, href: line === null ? LOG_PAGE : `${LOG_PAGE}#L${line}`, link: true, plain: false }];
}

const row = (label: string, parts: Part[], extra: Partial<Row> = {}): Row => ({ label, rowCls: "", parts, items: [], hasItems: false, tail: [], ...extra });

function longDate(date: string | null): string {
  const m = date === null ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : "date not recorded";
}

function reposText(repos: string[]): string {
  if (repos.length === 0) return "no repo recorded";
  return `${plural(repos.length, "repo", "repos")} ${repos.join(", ")}`;
}

function subtitle(night: NightJson): string {
  const n = night.tiles.interruptions;
  const interruptions = n === 0 ? "unattended" : `${count(n, "interruption", "interruptions")}, recovered automatically`;
  return `Night of ${longDate(night.date)} · ${reposText(night.repos)} · run time ${hms(night.tiles.durationSec)}, ${interruptions}`;
}

function strip(night: NightJson): { n: number; label: string }[] {
  const t = night.tiles;
  return [
    { n: t.flagsWorked, label: plural(t.flagsWorked, "flag worked", "flags worked") },
    { n: t.prsReady, label: plural(t.prsReady, "PR ready", "PRs ready") },
    { n: t.held, label: "held" },
    { n: t.skipped, label: "skipped" },
    { n: t.interruptions, label: plural(t.interruptions, "interruption", "interruptions") },
  ];
}

function utc(iso: string | null): string {
  return iso === null ? "" : iso.slice(11, 16);
}

function nextStep(f: NightFlag): string {
  if (f.outcome === "ready") return f.prNumber === null ? "Review and merge the PR" : `Review and merge PR #${f.prNumber}`;
  if (f.outcome === "failed") return "Read the log, then decide whether to retry";
  const cause = isTestHold(f) ? "the tests" : "the cause";
  return `Decide: keep the flag, or fix ${cause} by hand and let Sundown retry`;
}

function isTestHold(f: NightFlag): boolean {
  return f.failingTests.length > 0 || f.failingTruncated || (f.holdReason ?? "").includes("failing tests:");
}

function summary(f: NightFlag): string {
  if (f.outcome === "ready") {
    const pr = f.prNumber === null ? "The pull request" : `Pull request #${f.prNumber}`;
    return `${pr} is open for review. Nothing was merged.`;
  }
  const why = `${f.holdKey ?? "No reason was recorded"}${f.holdRest ?? "."}`;
  const name = f.prNumber === null ? "The pull request" : `Pull request #${f.prNumber}`;
  const pr = hasPr(f) ? `${name}, ${prState(f)}.` : "No pull request opened.";
  return f.outcome === "failed" ? `${pr} The flag failed. ${why}` : `${pr} ${why}`;
}

function hasPr(f: NightFlag): boolean {
  return f.prUrl !== null || f.prNumber !== null;
}

/** What became of a held or failed flag's pull request. */
function prState(f: NightFlag): string {
  if (f.prClosed === null) return "state not recorded";
  return f.prClosed ? "closed by Sundown (branch kept)" : "still open, not ready to merge";
}

function prRef(f: NightFlag): Part {
  const link = f.prUrl !== null && isHttps(f.prUrl) ? f.prUrl : null;
  return ref(f.prNumber === null ? "Opened" : `#${f.prNumber}`, link);
}

function prRow(f: NightFlag, raw: string | null): Row {
  if (f.outcome === "ready") return row("Pull request", [prRef(f), ...chip(raw, f.prLine)]);
  if (!hasPr(f)) return row("Pull request", [part("None opened")]);
  return row("Pull request", [prRef(f), part(`, ${prState(f)}`), ...chip(raw, f.prLine)]);
}

function changeRow(f: NightFlag): Row {
  if (f.linesRemoved === null) return row("Change", [part(NOT_RECORDED)]);
  const files = f.filesChanged === null ? "" : ` across ${count(f.filesChanged, "file", "files")}`;
  return row("Change", [part(`${count(f.linesRemoved, "line", "lines")} removed${files}`)]);
}

function testsRow(f: NightFlag): Row {
  if (f.tests === "passed") {
    const bare = f.untested?.length ? [part(`; no tests in ${f.untested.join(", ")} (compiled only)`)] : [];
    return row("Tests", [part("Passed", "ok"), ...bare]);
  }
  return row("Tests", [f.tests === "failed" ? part("Failed", "bad") : part(NOT_RECORDED)]);
}

function courtRow(f: NightFlag): Row {
  const backs = f.sendBacks === 0 ? "no send-backs" : count(f.sendBacks, "send-back", "send-backs");
  if (f.outcome === "ready") {
    if (f.verdictLine === null) return row("Court review", [part(NOT_RECORDED)]);
    return row("Court review", [part(f.sendBacks === 0 ? "Approved on the first attempt, no send-backs" : `Approved after ${backs}`)]);
  }
  if (f.verdictLine === null) return row("Court review", [part(NOT_RECORDED)]);
  return row("Court review", [part(f.sendBacks === 0 ? "Held, no send-backs" : `Held after ${backs}`)]);
}

function sonarRow(f: NightFlag): Row {
  const { gate, newIssues } = f.sonar;
  if (gate === null) return row("SonarQube", [part(NOT_RECORDED)]);
  if (gate === "failed") return row("SonarQube", [part("Quality gate failed", "bad")]);
  const parts = [part("Quality gate passed", "ok")];
  if (newIssues !== null) parts.push(part(`, ${count(newIssues, "new issue", "new issues")}`));
  return row("SonarQube", parts);
}

function detailsRow(f: NightFlag, raw: string | null): Row {
  const d = f.details;
  const age = d.ageDays === null ? "not recorded" : count(d.ageDays, "day", "days");
  const parts = [part(`Age ${age} · owner ${d.owner ?? "not recorded"} · defined at `)];
  parts.push(d.definedAt === null ? part("not recorded") : part(d.definedAt, "mono"));
  return row("Flag details", [...parts, ...chip(raw, d.line)]);
}

function timeRow(f: NightFlag): Row {
  if (f.startIso === null || f.endIso === null) return row("Time worked", [part(NOT_RECORDED)]);
  const sec = (Date.parse(f.endIso) - Date.parse(f.startIso)) / 1000;
  return row("Time worked", [part(`${utc(f.startIso)} to ${utc(f.endIso)} UTC, ${hms(sec)}`)]);
}

function nextRow(f: NightFlag): Row {
  return row("Your next step", [part(nextStep(f), "strong")], { rowCls: "next" });
}

function whyRow(f: NightFlag, raw: string | null): Row {
  return row("Why it was held", [part(f.holdKey ?? "No reason was recorded", "warn"), part(f.holdRest ?? "."), ...chip(raw, f.reasonLine)]);
}

function failingRow(f: NightFlag): Row[] {
  if (!isTestHold(f)) return [];
  const tail = f.failingTruncated ? [part("The log cut this list short, so more tests may have failed.", "note")] : [];
  return [row("Failing tests", [part("As recorded in the log:")], { items: f.failingTests.map((text) => ({ text })), hasItems: f.failingTests.length > 0, tail })];
}

function triedRow(f: NightFlag): Row {
  const prompts = f.surgeonPrompts === 0 ? "Surgeon sent no prompts to Tirion." : `Surgeon sent ${count(f.surgeonPrompts, "prompt", "prompts")} to Tirion.`;
  const text = `${prompts}${f.testMedicRan ? " Test Medic ran." : ""}${isTestHold(f) ? " Tests still failed." : ""}`;
  return row("What was tried", [part(text)]);
}

function rowsOf(f: NightFlag, raw: string | null): Row[] {
  if (f.outcome === "ready") {
    return [prRow(f, raw), changeRow(f), testsRow(f), courtRow(f), sonarRow(f), detailsRow(f, raw), timeRow(f), nextRow(f)];
  }
  return [prRow(f, raw), whyRow(f, raw), ...failingRow(f), triedRow(f), courtRow(f), detailsRow(f, raw), timeRow(f), nextRow(f)];
}

function flagView(f: NightFlag, total: number, raw: string | null) {
  const st = STATUS[f.outcome];
  const showPr = f.outcome === "ready" ? f.prNumber !== null : hasPr(f);
  return {
    anchor: `flag-${f.slug}`,
    href: `#flag-${f.slug}`,
    index: f.index,
    ordinal: `FLAG ${f.index} OF ${total} · ${f.repo ?? "repo not recorded"}`,
    flag: f.flag,
    statusCls: st.cls,
    statusLabel: st.label,
    summary: summary(f),
    nextStep: nextStep(f),
    pr: showPr ? prRef(f) : part("none"),
    rows: rowsOf(f, raw),
  };
}

function ticks(totalSec: number) {
  const step = TICK_STEPS.find((s) => Math.floor(totalSec / 60 / s) + 1 <= MAX_TICKS) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const out: { label: string; leftPct: number }[] = [];
  for (let m = 0; m * 60 <= totalSec && out.length < MAX_TICKS; m += step) {
    out.push({ label: `${m} min`, leftPct: totalSec > 0 ? round((m * 60 * 100) / totalSec) : 0 });
  }
  return out;
}

const round = (n: number): number => Math.round(n * 100) / 100;

interface Lane {
  label: string;
  barCls: string;
  text: string;
  leftPct: number;
  widthPct: number;
  bar: boolean;
  tick: boolean;
  tickName: string;
}

function laneOf(night: NightJson, label: string, barCls: string, text: string, span: { startIso: string; endIso: string } | null, tickName = ""): Lane {
  const start = night.startIso === null ? 0 : Date.parse(night.startIso);
  const total = night.endIso === null ? 0 : Date.parse(night.endIso) - start;
  const at = (iso: string) => (total > 0 ? ((Date.parse(iso) - start) / total) * 100 : 0);
  const from = span === null || total <= 0 ? 0 : Math.max(0, Math.min(100, at(span.startIso)));
  const long = span === null || total <= 0 ? 100 : at(span.endIso) - at(span.startIso);
  const width = Math.max(MIN_BAR_PCT, Math.min(100 - from, long));
  const left = Math.min(from, 100 - width);
  return { label, barCls, text, leftPct: round(left), widthPct: round(width), bar: tickName === "", tick: tickName !== "", tickName };
}

function lanesOf(night: NightJson): Lane[] {
  const flagLanes = night.flags.map((f) => {
    const span = f.startIso !== null && f.endIso !== null ? { startIso: f.startIso, endIso: f.endIso } : null;
    return laneOf(night, `${f.index} · ${f.flag}`, `bar-${STATUS[f.outcome].cls}`, STATUS[f.outcome].label, span);
  });
  const gaps = night.gaps.map((g) => laneOf(night, "Interrupted → resumed", "bar-gap", "", g));
  const waits = night.waits.map((w) => laneOf(night, "Rate-limit wait", "bar-wait", "", w));
  const switches = night.repoSwitches.map((s) => laneOf(night, "Repo switch", "bar-switch", "", { startIso: s.atIso, endIso: s.atIso }, s.repo));
  return [...flagLanes, ...gaps, ...waits, ...switches];
}

function timelineNote(night: NightJson): string {
  const n = night.tiles.interruptions;
  const w = night.waits.length;
  const clock = night.startIso !== null && night.endIso !== null ? ` Clock times: ${utc(night.startIso)} to ${utc(night.endIso)} UTC.` : "";
  if (n === 0 && w === 0) return `No interruptions and no rate-limit waits this night.${clock}`;
  const total = hms(night.run.limitWaitSec);
  return `${count(n, "interruption", "interruptions")} and ${count(w, "rate-limit wait", "rate-limit waits")} (${total}).${clock}`;
}

function timelineView(night: NightJson) {
  const total = night.startIso !== null && night.endIso !== null ? (Date.parse(night.endIso) - Date.parse(night.startIso)) / 1000 : 0;
  const hasFlags = night.flags.length > 0;
  return { show: hasFlags, ticks: hasFlags ? ticks(Math.max(0, total)) : [], lanes: hasFlags ? lanesOf(night) : [], note: timelineNote(night) };
}

function detailsView(night: NightJson): { label: string; value: string }[] {
  const r = night.run;
  const num = (n: number | null) => (n === null ? NOT_RECORDED : String(n));
  return [
    { label: "Flags queued", value: num(r.queued) },
    { label: "Left in queue", value: num(r.left) },
    { label: "Tirion calls", value: num(r.tirionCalls) },
    { label: "Court send-backs", value: String(r.sendBacks) },
    { label: "Interruptions", value: String(night.tiles.interruptions) },
    { label: "Rate-limit pauses", value: `${r.limitPauses} (${hms(r.limitWaitSec)})` },
    { label: "Cost", value: r.costUsd === null ? "Not tracked" : `$${r.costUsd.toFixed(2)}` },
    { label: "Why the run ended", value: r.endReason === null ? NOT_RECORDED : (nightEndWords(r.endReason, r.endMessage) ?? r.endReason) },
  ];
}

function skipGroups(night: NightJson): { count: number; reason: string }[] {
  const groups = new Map<string, number>();
  for (const s of night.skipped) groups.set(s.reason, (groups.get(s.reason) ?? 0) + 1);
  return [...groups]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([reason, n]) => ({ count: n, reason: SKIP_WORDS[reason] ?? reason }));
}

function footerRef(value: string | null, fallback: string, href: string | null): Part {
  return value === null ? part(fallback) : ref(value, href);
}

/** Links into the repo, only when the repo url (github https) and the full commit are both known. */
function repoLinks(night: NightJson): { config: string | null; version: string | null } {
  const { repoUrl, commit, config } = night.links;
  const base = repoUrl === null ? null : normalizeRepoUrl(repoUrl);
  if (base === null || commit === null || !FULL_SHA.test(commit)) return { config: null, version: null };
  const configOk = config !== null && CONFIG_PATH.test(config);
  return { config: configOk ? `${base}/blob/${commit}/${config}` : null, version: `${base}/commit/${commit}` };
}

function footerView(night: NightJson) {
  const raw = night.links.rawLog === null ? null : safeHref(night.links.rawLog);
  const links = repoLinks(night);
  return {
    rawLog: raw === null ? part("not recorded") : ref("Raw log", LOG_PAGE),
    rawFile: footerRef(raw, "not recorded", raw),
    config: footerRef(night.links.config, "not recorded", links.config),
    version: footerRef(night.links.version, "not recorded", links.version),
  };
}

export function buildView(night: NightJson) {
  const raw = night.links.rawLog;
  return {
    subtitle: subtitle(night),
    strip: strip(night),
    flags: night.flags.map((f) => flagView(f, night.flags.length, raw)),
    timeline: timelineView(night),
    details: detailsView(night),
    skipped: { count: night.skipped.length, groups: skipGroups(night) },
    footer: footerView(night),
  };
}
