// Per-night log viewer: the raw run log, one anchored row per non-blank line, filled into log-template.html.
import { renderTemplate } from "./render.ts";
import { safeHref } from "./view.ts";

export interface LogPageMeta {
  date: string;
  runId: string | null;
  /** Path of the raw .jsonl relative to the page. */
  rawHref: string;
}

/** Rows keep the 1-based file line number; blank lines are not shown. */
export function logRows(text: string): { n: number; text: string }[] {
  const rows: { n: number; text: string }[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() !== "") rows.push({ n: i + 1, text: line });
  });
  return rows;
}

export function renderLogPage(text: string, meta: LogPageMeta, template: string): string {
  const rows = logRows(text);
  const href = safeHref(meta.rawHref);
  return renderTemplate(template, {
    date: meta.date,
    runId: meta.runId ?? "not recorded",
    count: rows.length,
    raw: href === null ? { link: false, href: "" } : { link: true, href },
    rows,
  });
}
