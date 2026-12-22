// Night Editor part 3: one self-contained HTML dashboard rendered from the facts and the raw log.
import { flagLabel } from "./facts.ts";
import type { FlagFacts, LogLine, NightFacts, RestartFact } from "./facts.ts";
import { formatDuration, renderMarkdown } from "./report.ts";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const HTTPS_URL = /^https:\/\/[^\s<>"'`]+$/;
const MARK: Record<FlagFacts["outcome"], string> = { ready: "\u2714 ready", held: "\u23F8 held", failed: "\u2716 failed" };

/** Inline conversion of one already-escaped text run: https links and `[log Ln]` anchors. */
function inline(escaped: string, known: Set<number>): string {
  return escaped
    .split(/(`[^`\n]*`)/)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) return `<code>${part.slice(1, -1)}</code>`;
      return part
        .replace(/https:\/\/[^\s<]+?(?=[.,;]?(?:\s|$))/g, (u) => (HTTPS_URL.test(u.replace(/&amp;/g, "&")) ? `<a href="${u}" rel="noopener noreferrer">${u}</a>` : u))
        .replace(/\[log L(\d+)\]/g, (m, n: string) => (known.has(Number(n)) ? `<a class="ref" href="#L${n}">${m}</a>` : m));
    })
    .join("");
}

/** Minimal converter for the report's own Markdown subset; every inserted string is escaped. */
export function markdownToHtml(markdown: string, known: Set<number>): string {
  const out: string[] = [];
  let inList = false;
  let inTable = false;
  const closeList = () => {
    if (inList) out.push("</ul>");
    inList = false;
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (line === "") {
      closeList();
      continue;
    }
    const h = /^(#{1,3}) (.*)$/.exec(line);
    if (line.startsWith("|")) {
      closeList();
      const cells = line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^-+$/.test(c))) continue;
      if (!inTable) out.push("<table>");
      const tag = inTable ? "td" : "th";
      inTable = true;
      out.push(`<tr>${cells.map((c) => `<${tag}>${inline(esc(c), known)}</${tag}>`).join("")}</tr>`);
      continue;
    }
    if (inTable) {
      out.push("</table>");
      inTable = false;
    }
    if (h) {
      closeList();
      out.push(`<h${h[1]!.length + 1}>${inline(esc(h[2]!), known)}</h${h[1]!.length + 1}>`);
    } else if (line.startsWith("- ")) {
      if (!inList) out.push("<ul>");
      inList = true;
      out.push(`<li>${inline(esc(line.slice(2)), known)}</li>`);
    } else if (line.startsWith("> ")) {
      out.push(`<blockquote>${inline(esc(line.slice(2)), known)}</blockquote>`);
    } else {
      closeList();
      out.push(`<p>${inline(esc(line), known)}</p>`);
    }
  }
  closeList();
  if (inTable) out.push("</table>");
  return out.join("\n");
}

const firstLine = (f: FlagFacts): number | undefined => {
  const ls = [...f.evidence.map((e) => e.line), ...f.sendBacks.map((s) => s.line)];
  return ls.length ? Math.min(...ls) : undefined;
};

function timeline(facts: NightFacts, known: Set<number>): string {
  type Item = { at: number; html: string };
  const items: Item[] = [];
  const link = (inner: string, line: number | undefined, cls: string, attrs: string, style: string) =>
    line !== undefined && known.has(line)
      ? `<a class="${cls}" ${attrs} style="${style}" href="#L${line}">${inner}</a>`
      : `<span class="${cls}" ${attrs} style="${style}">${inner}</span>`;
  for (const f of facts.flags) {
    const at = firstLine(f) ?? Number.MAX_SAFE_INTEGER;
    const name = esc(flagLabel(f, facts.flags));
    const label = `${MARK[f.outcome]}: ${name}`;
    items.push({
      at,
      html: link(label, firstLine(f), `seg ${f.outcome}`, `data-seg="${name}" data-outcome="${f.outcome}" title="${label} (${esc(formatDuration(f.durationSec))})"`, `flex-grow:${Math.max(Math.round(f.durationSec), 1)}`),
    });
  }
  facts.restarts.forEach((r: RestartFact) => {
    const skipped = r.skipped.length ? r.skipped.map(esc).join(", ") : "no steps";
    items.push({
      at: r.line - 0.5,
      html: link(`\u21BB restart gap<br><small>skipped: ${skipped}</small>`, r.line, "gap", `data-restart="${r.line}"`, ""),
    });
  });
  items.sort((a, b) => a.at - b.at);
  if (items.length === 0) return `<p class="muted">No flags reached an outcome.</p>`;
  return `<div class="timeline">${items.map((i) => i.html).join("")}</div>`;
}

function logView(lines: LogLine[]): string {
  const rows = lines.map((l) => {
    const e = l.event;
    const text = `${e.ts} ${e.agent} ${e.event}${e.flag ? ` [${e.flag}]` : ""}${e.data !== undefined ? ` ${JSON.stringify(e.data)}` : ""}`;
    return `<div class="ll" id="L${l.line}"><span class="n">${l.line}</span>${esc(text)}</div>`;
  });
  return `<details id="logview"><summary>Raw log (${lines.length} lines)</summary>\n<div class="log">${rows.join("\n")}</div></details>`;
}

const CSS = `body{font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:960px;padding:1rem;color:#1b1f23}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:.6rem}
.tile{border:1px solid #d0d7de;border-radius:6px;padding:.5rem .8rem}.tile b{display:block;font-size:1.5rem}
.timeline{display:flex;gap:3px;overflow-x:auto;padding:.4rem 0}
.seg,.gap{min-width:90px;padding:.4rem .5rem;border-radius:4px;color:#111;text-decoration:none;font-size:.85rem;overflow:hidden}
.seg.ready{background:#b7e4c7;border:2px solid #2d6a4f}.seg.held{background:#ffe8a3;border:2px dashed #9a6700}.seg.failed{background:#f5b7b1;border:2px double #a40e26}
.gap{flex:0 0 auto;border:2px dotted #555;background:repeating-linear-gradient(45deg,#eee,#eee 6px,#fff 6px,#fff 12px);text-decoration:none}
table{border-collapse:collapse;width:100%;font-size:.85rem}td,th{border:1px solid #d0d7de;padding:.25rem .4rem;text-align:left;vertical-align:top}
.muted{color:#57606a}code{background:#f0f2f4;padding:0 .2em}blockquote{margin:.2rem 0 .2rem 1rem;color:#444}
.log{font:12px/1.4 ui-monospace,monospace;max-height:24rem;overflow:auto;background:#f6f8fa;padding:.5rem}.ll{white-space:pre-wrap;word-break:break-all}.ll:target{background:#fff3b0}.n{display:inline-block;min-width:3.5em;color:#57606a}`;

const JS = `function o(){if(location.hash.indexOf('#L')===0)document.getElementById('logview').open=true}addEventListener('hashchange',o);o();`;

export interface DashboardOpts {
  /** Raw log lines to embed; refs to lines outside this set stay plain text. */
  log?: LogLine[];
  title?: string;
}

/** `markdownHtml` must already be escaped HTML; when omitted the report is rendered from the facts. */
export function renderDashboard(facts: NightFacts, markdownHtml?: string, opts: DashboardOpts = {}): string {
  const lines = opts.log ?? [];
  const known = new Set(lines.map((l) => l.line));
  const t = facts.totals;
  const tile = (label: string, value: string) => `<div class="tile"><b>${esc(value)}</b>${esc(label)}</div>`;
  const body = markdownHtml ?? markdownToHtml(renderMarkdown(facts), known);
  const title = esc(opts.title ?? "Morning Report");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${CSS}</style></head><body>
<h1>${title}</h1>
<section class="tiles">${[
    tile("PRs ready", String(t.ready)),
    tile("dead lines removed", t.linesRemoved.toLocaleString("en-US")),
    tile("held", String(t.held)),
    tile("failed", String(t.failed)),
    tile("cost", `$${t.costUsd.toFixed(2)}`),
    tile("run time", formatDuration(t.durationSec)),
  ].join("")}</section>
<h2>Night timeline</h2>
${timeline(facts, known)}
<section class="report">
${body}
</section>
${logView(lines)}
<script>${JS}</script>
</body></html>
`;
}
