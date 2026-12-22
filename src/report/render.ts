// Fixed-template renderer: a tiny deterministic engine, a Slack text renderer (never sends) and the nights index.
import { nightEndWords } from "./endWords.ts";
import type { NightFlag, NightJson, NightStatus } from "./nightJson.ts";
import { buildView, hms, safeHref } from "./view.ts";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

type BlockKind = "each" | "empty" | "if";
type Node = { t: "text"; s: string } | { t: "var"; p: string } | { t: BlockKind; p: string; body: Node[] };

const TOKEN = /<!--(each|empty|if) ([\w.]+)-->|<!--\/(each|empty|if)-->|\{\{\s*([\w.]+)\s*\}\}/g;

function parse(template: string): Node[] {
  const root: Node[] = [];
  const stack: { kind: BlockKind; body: Node[] }[] = [];
  let out = root;
  let last = 0;
  for (const m of template.matchAll(TOKEN)) {
    if (m.index > last) out.push({ t: "text", s: template.slice(last, m.index) });
    last = m.index + m[0].length;
    if (m[4] !== undefined) {
      out.push({ t: "var", p: m[4] });
    } else if (m[1] !== undefined) {
      const body: Node[] = [];
      out.push({ t: m[1] as BlockKind, p: m[2]!, body });
      stack.push({ kind: m[1] as BlockKind, body: out });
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

interface Scope {
  root: unknown;
  item: unknown;
  hasItem: boolean;
}

function lookup(path: string, scope: Scope): unknown {
  const parts = path.split(".");
  let cur: unknown = scope.root;
  if (parts[0] === "item") {
    if (!scope.hasItem) throw new Error(`unknown placeholder: ${path}`);
    cur = scope.item;
    parts.shift();
  }
  for (const p of parts) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, p)) throw new Error(`unknown placeholder: ${path}`);
    cur = (cur as Record<string, unknown>)[p];
    if (cur === undefined) throw new Error(`unknown placeholder: ${path}`);
  }
  return cur;
}

function renderVar(path: string, scope: Scope): string {
  const v = lookup(path, scope);
  if (v === null) return "—";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return esc(String(v));
  throw new Error(`placeholder is not a scalar: ${path}`);
}

function truthy(v: unknown): boolean {
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

function renderBlock(n: Extract<Node, { body: Node[] }>, scope: Scope): string {
  const v = lookup(n.p, scope);
  if (n.t === "if") return truthy(v) ? run(n.body, scope) : "";
  if (!Array.isArray(v)) throw new Error(`not a list: ${n.p}`);
  if (n.t === "empty") return v.length === 0 ? run(n.body, scope) : "";
  return v.map((it) => run(n.body, { root: scope.root, item: it, hasItem: true })).join("");
}

function run(nodes: Node[], scope: Scope): string {
  let out = "";
  for (const n of nodes) {
    if (n.t === "text") out += n.s;
    else if (n.t === "var") out += renderVar(n.p, scope);
    else out += renderBlock(n, scope);
  }
  return out;
}

/** Fill a template: {{path}} (escaped), <!--each list-->…<!--/each-->, <!--empty list-->…<!--/empty-->, <!--if path-->…<!--/if-->. Unknown paths throw. */
export function renderTemplate(template: string, data: unknown): string {
  return run(parse(template), { root: data, item: undefined, hasItem: false });
}

export function renderReport(night: NightJson, template: string): string {
  return renderTemplate(template, buildView(night));
}

const STATUS_LABEL: Record<NightStatus, string> = { completed: "Completed", completed_with_issues: "Completed with issues", stopped: "Stopped" };
const SLACK_MAX = 5;

function slackReady(f: NightFlag): string {
  return `- ${f.repo ? `${f.repo} / ` : ""}${f.flag}: ${f.prUrl ?? "no PR link logged"}`;
}

function capped(items: string[]): string[] {
  const shown = items.slice(0, SLACK_MAX);
  return items.length > SLACK_MAX ? [...shown, `and ${items.length - SLACK_MAX} more, see the report`] : shown;
}

const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function slackHeadline(night: NightJson): string {
  const n = night.tiles.prsReady;
  const prs = `${counted(n, "PR", "PRs")} ready`;
  if (night.status === "stopped") return `night stopped early, ${n > 0 ? prs : "nothing ready"}`;
  return n > 0 ? prs : "nothing ready for review";
}

export function renderSlack(night: NightJson, reportUrl: string): string {
  const t = night.tiles;
  const ready = night.flags.filter((f) => f.outcome === "ready");
  const held = night.flags.filter((f) => f.outcome === "held").length;
  const failed = night.flags.filter((f) => f.outcome === "failed").length;
  const crashes = t.interruptions > 0 ? `, recovered from ${counted(t.interruptions, "crash", "crashes")}` : "";
  const out: string[] = [
    `Sundown nightly report ${night.date ?? "(date unknown)"}: ${slackHeadline(night)}`,
    `${counted(t.flagsWorked, "flag", "flags")} worked on in ${hms(t.durationSec)}${crashes}`,
  ];
  const why = night.run.endReason === null ? undefined : nightEndWords(night.run.endReason, night.run.endMessage);
  if (why) out.push(why);
  if (ready.length) out.push("", "Ready for review:", ...capped(ready.map(slackReady)));
  const counts = [
    held ? `${counted(held, "flag", "flags")} held for a decision` : "",
    failed ? `${failed} failed` : "",
    night.skipped.length ? `${night.skipped.length} skipped by Scout` : "",
  ].filter(Boolean);
  if (counts.length) out.push("", counts.join(", "));
  out.push("", `Full report: ${reportUrl}`);
  return out.join("\n") + "\n";
}

const INDEX_CSS = `:root{--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--band:#f3f4f6;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e}
*{box-sizing:border-box}body{margin:0;background:#fff;color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 40px}h1{font-size:24px;margin:0 0 12px;padding-bottom:12px;border-bottom:4px solid var(--fg)}
a{color:var(--fg)}.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line)}
th{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.pill{display:inline-block;padding:1px 10px;border-radius:999px;font-size:12px;font-weight:700;color:#fff}
.completed{background:var(--ok)}.completed_with_issues{background:var(--warn)}.stopped{background:var(--bad)}.unknown{background:var(--muted)}
@media print{main{max-width:none;padding:0}}`;

export function renderIndex(nights: { date: string; status: string; ready: number; held: number; href: string }[]): string {
  const sorted = [...nights].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const rows = sorted.map((n) => {
    const href = safeHref(n.href);
    const known = Object.hasOwn(STATUS_LABEL, n.status);
    const label = known ? STATUS_LABEL[n.status as NightStatus] : n.status;
    const date = href ? `<a href="${esc(href)}">${esc(n.date)}</a>` : esc(n.date);
    return `<tr><td>${date}</td><td><span class="pill ${known ? n.status : "unknown"}">${esc(label)}</span></td><td>${n.ready}</td><td>${n.held}</td></tr>`;
  });
  const none = rows.length === 0 ? "<p>No nights recorded</p>" : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sundown · Nightly Reports</title>
<style>${INDEX_CSS}</style></head><body><main>
<h1>Sundown · Nightly Reports</h1>
<div class="scroll"><table><thead><tr><th scope="col">Date</th><th scope="col">Status</th><th scope="col">PRs ready</th><th scope="col">Held or failed</th></tr></thead><tbody>
${rows.join("\n")}
</tbody></table></div>
${none}
</main></body></html>
`;
}
