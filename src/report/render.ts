// Fixed-template renderer: a tiny deterministic engine, a Slack text renderer (never sends) and the nights index.
import type { NightJson, NightStatus } from "./nightJson.ts";
import { slug } from "./nightJson.ts";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

type Node =
  | { t: "text"; s: string }
  | { t: "var"; p: string }
  | { t: "each" | "empty"; p: string; body: Node[] };

const TOKEN = /<!--each ([\w.]+)-->|<!--empty ([\w.]+)-->|<!--\/(each|empty)-->|\{\{\s*([\w.]+)\s*\}\}/g;

function parse(template: string): Node[] {
  const root: Node[] = [];
  const stack: { kind: "each" | "empty"; body: Node[] }[] = [];
  let out = root;
  let last = 0;
  for (const m of template.matchAll(TOKEN)) {
    if (m.index > last) out.push({ t: "text", s: template.slice(last, m.index) });
    last = m.index + m[0].length;
    if (m[4] !== undefined) {
      out.push({ t: "var", p: m[4] });
    } else if (m[1] !== undefined || m[2] !== undefined) {
      const kind = m[1] !== undefined ? "each" : "empty";
      const body: Node[] = [];
      out.push({ t: kind, p: (m[1] ?? m[2])!, body });
      stack.push({ kind, body: out });
      out = body;
    } else {
      const top = stack.pop();
      if (!top || top.kind !== m[3]) throw new Error(`unbalanced <!--/${m[3]}-->`);
      out = top.body;
    }
  }
  if (stack.length) throw new Error("unclosed block in template");
  if (last < template.length) out.push({ t: "text", s: template.slice(last) });
  return root;
}

function lookup(path: string, root: unknown, item: unknown, hasItem: boolean): unknown {
  const parts = path.split(".");
  let cur: unknown;
  if (parts[0] === "item") {
    if (!hasItem) throw new Error(`unknown placeholder: ${path}`);
    cur = item;
    parts.shift();
  } else {
    cur = root;
  }
  for (const p of parts) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, p)) throw new Error(`unknown placeholder: ${path}`);
    cur = (cur as Record<string, unknown>)[p];
    if (cur === undefined) throw new Error(`unknown placeholder: ${path}`);
  }
  return cur;
}

function run(nodes: Node[], root: unknown, item: unknown, hasItem: boolean): string {
  let out = "";
  for (const n of nodes) {
    if (n.t === "text") {
      out += n.s;
    } else if (n.t === "var") {
      const v = lookup(n.p, root, item, hasItem);
      if (v === null) out += "—";
      else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out += esc(String(v));
      else throw new Error(`placeholder is not a scalar: ${n.p}`);
    } else {
      const list = lookup(n.p, root, item, hasItem);
      if (!Array.isArray(list)) throw new Error(`not a list: ${n.p}`);
      if (n.t === "each") for (const it of list) out += run(n.body, root, it, true);
      else if (list.length === 0) out += run(n.body, root, item, hasItem);
    }
  }
  return out;
}

/** Fill a template: {{path}} (escaped), <!--each list-->…<!--/each-->, <!--empty list-->…<!--/empty-->. Unknown paths throw. */
export function renderTemplate(template: string, data: unknown): string {
  return run(parse(template), data, undefined, false);
}

const STATUS_LABEL: Record<NightStatus, string> = { completed: "Completed", completed_with_issues: "Completed with issues", stopped: "Stopped" };

function isHttps(u: string): boolean {
  try {
    return new URL(u).protocol === "https:";
  } catch {
    return false;
  }
}

function linkView(value: string | null, label?: string) {
  const links = value !== null && isHttps(value) ? [{ url: value, label: label ?? value }] : [];
  const plain = value !== null && links.length === 0 ? [{ text: value }] : [];
  return { links, plain, any: [...links, ...plain] };
}

function hms(sec: number | null): string {
  if (sec === null) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${Math.floor(sec % 60)}s` : `${Math.floor(sec)}s`;
}

function timelineView(night: NightJson) {
  const segs = night.timeline.segments;
  const markers = segs.filter((s) => s.kind === "repoSwitch").length;
  const MARK = 0.4;
  const dur = (s: (typeof segs)[number]) => (s.kind === "repoSwitch" ? 0 : Math.max(0, Date.parse(s.endIso) - Date.parse(s.startIso)));
  const total = segs.reduce((n, s) => n + dur(s), 0);
  const room = Math.max(0, 100 - MARK * markers);
  return segs.map((s) => {
    const cls =
      s.kind === "flag" ? `seg-${s.outcome ?? "held"}` : s.kind === "wait" ? "seg-wait" : s.kind === "gap" ? "seg-gap" : "seg-switch";
    const widthPct = s.kind === "repoSwitch" ? MARK : total > 0 ? Math.round((dur(s) / total) * room * 100) / 100 : 0;
    const title = s.kind === "repoSwitch" ? `${s.label} at ${s.startIso}` : `${s.label} (${s.startIso} to ${s.endIso})`;
    return { cls, widthPct, title, label: s.label };
  });
}

const MAX_ACTIONS = 8;
const SLACK_MAX = 5;

function skippedGroups(night: NightJson) {
  const groups = new Map<string, string[]>();
  for (const s of night.skipped) {
    const names = groups.get(s.reason) ?? [];
    names.push(s.repo ? `${s.repo} / ${s.flag}` : s.flag);
    groups.set(s.reason, names);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).map(([reason, flags]) => ({ reason, count: flags.length, flags }));
}

export function renderReport(night: NightJson, template: string): string {
  const view = {
    ...night,
    actions: night.actions.length > MAX_ACTIONS ? [...night.actions.slice(0, MAX_ACTIONS), `and ${night.actions.length - MAX_ACTIONS} more in the report`] : night.actions,
    skippedGroups: skippedGroups(night),
    statusLabel: STATUS_LABEL[night.status],
    tilesText: { duration: hms(night.tiles.durationSec), skipped: `${night.skipped.length} skipped by Scout` },
    segments: timelineView(night),
    ready: night.ready.map((r) => ({ ...r, pr: linkView(r.prUrl, `PR #${/\/pull\/(\d+)/.exec(r.prUrl ?? "")?.[1] ?? "?"}`) })),
    knowledge: night.knowledge.map((k) => ({ ...k, tag: k.scope === "repo" ? `repo: ${k.repo ?? "unknown"}` : "general" })),
    metricsText: { cost: night.metrics.costUsd === null ? null : night.metrics.costUsd.toFixed(2), wait: hms(night.metrics.limitWaitSec) },
    footer: [
      { label: "Raw log", ...linkView(night.links.rawLog) },
      { label: "Config", ...linkView(night.links.config) },
      { label: "Version", ...linkView(night.links.version) },
    ],
  };
  return renderTemplate(template, view);
}

export function renderSlack(night: NightJson, reportUrl: string): string {
  const t = night.tiles;
  const out: string[] = [
    `Sundown nightly report ${night.date ?? "(date unknown)"}: ${STATUS_LABEL[night.status]}`,
    `${t.flagsProcessed} flags processed, ${t.prsReady} PRs ready, ${t.held} held or failed, ${t.interruptionsRecovered} interruptions recovered, duration ${hms(t.durationSec)}`,
  ];
  if (night.ready.length) {
    out.push("", "Ready for review:");
    for (const r of night.ready) out.push(`- ${r.repo ? `${r.repo} / ` : ""}${r.flag}: ${r.prUrl ?? "no PR link logged"}`);
  }
  if (night.held.length) {
    out.push("", "Held:");
    for (const h of night.held.slice(0, SLACK_MAX)) out.push(`- ${h.flag}${h.reason ? ` (${h.reason})` : ""}: ${reportUrl}#${h.anchor || `held-${slug(h.flag)}`}`);
    if (night.held.length > SLACK_MAX) out.push(`and ${night.held.length - SLACK_MAX} more, see the report`);
  }
  if (night.actions.length) {
    out.push("", "Recommended actions:");
    for (const a of night.actions.slice(0, SLACK_MAX)) out.push(`- ${a}`);
    if (night.actions.length > SLACK_MAX) out.push(`and ${night.actions.length - SLACK_MAX} more, see the report`);
  }
  if (night.skipped.length) out.push("", `${night.skipped.length} flags skipped by Scout (see the report)`);
  out.push("", `Full report: ${reportUrl}`);
  return out.join("\n") + "\n";
}

const INDEX_CSS = `:root{--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--bg:#f6f8fa;--accent:#0969da;--ok:#1a7f37;--warn:#bf8700;--bad:#cf222e}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:1040px;margin:0 auto;padding:20px 16px 40px}h1{font-size:22px;margin:0 0 12px}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line)}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line)}
th{background:var(--bg);font-size:12px;color:var(--muted)}.completed{color:var(--ok)}.completed_with_issues{color:var(--warn)}.stopped{color:var(--bad)}
@media print{body{background:#fff}main{max-width:none;padding:0}}`;

function safeHref(h: string): string | null {
  if (isHttps(h)) return h;
  return /^[A-Za-z0-9_.\-/#]+$/.test(h) ? h : null;
}

export function renderIndex(nights: { date: string; status: string; ready: number; held: number; href: string }[]): string {
  const sorted = [...nights].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const rows = sorted.map((n) => {
    const href = safeHref(n.href);
    const label = (STATUS_LABEL as Record<string, string>)[n.status] ?? n.status;
    const cls = /^[a-z_]+$/.test(n.status) ? n.status : "";
    return `<tr><td>${href ? `<a href="${esc(href)}">${esc(n.date)}</a>` : esc(n.date)}</td><td class="${cls}">${esc(label)}</td><td>${n.ready}</td><td>${n.held}</td></tr>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sundown · Nightly Reports</title>
<style>${INDEX_CSS}</style></head><body><main>
<h1>Sundown · Nightly Reports</h1>
<div class="scroll"><table><thead><tr><th>Date</th><th>Status</th><th>PRs ready</th><th>Held or failed</th></tr></thead><tbody>
${rows.join("\n")}
</tbody></table></div>
${rows.length === 0 ? "<p>No nights recorded</p>" : ""}
</main></body></html>
`;
}
