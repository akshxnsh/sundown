// Night Editor CLI: run log in, Markdown report, HTML dashboard and an index of nights out.
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildFacts, readLogLines } from "../editor/facts.ts";
import { renderChecked } from "../editor/report.ts";
import { esc, markdownToHtml, renderDashboard } from "../editor/dashboard.ts";
import { resolveInside } from "../validate.ts";
import { stripLogTags } from "../text.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface EditorLogLike {
  write(event: { agent: "nightEditor"; event: string; data?: unknown }): unknown;
}

export interface EditorDeps {
  render?: typeof renderChecked;
}

export interface EditorResult {
  ok: boolean;
  files: string[];
  unmatched?: string[];
  error?: string;
}

function nightDate(logPath: string, firstTs?: string): string {
  const dir = basename(dirname(logPath));
  if (DATE_RE.test(dir)) return dir;
  const d = firstTs?.slice(0, 10) ?? "";
  if (DATE_RE.test(d)) return d;
  throw new Error("cannot determine the night's date from the log path or its first event");
}

function indexHtml(outDir: string): string {
  const nights = readdirSync(outDir)
    .filter((f) => f.endsWith(".md") && DATE_RE.test(f.slice(0, -3)))
    .map((f) => f.slice(0, -3))
    .sort((a, b) => a.localeCompare(b))
    .reverse();
  const items = nights.map((d) => {
    const top = readFileSync(join(outDir, `${d}.md`), "utf8").split("\n").find((l) => l.startsWith("Overnight:")) ?? "";
    return `<li><a href="${esc(d)}.html">${esc(d)}</a> ${esc(stripLogTags(top))}</li>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Nights</title></head><body>
<h1>Nights</h1>
<ul>
${items.join("\n")}
</ul>
</body></html>
`;
}

export function runEditor(a: { log: string; out: string; cwd?: string }, log?: EditorLogLike, deps: EditorDeps = {}): EditorResult {
  const cwd = a.cwd ?? process.cwd();
  const logPath = resolveInside(cwd, a.log);
  if (!logPath.endsWith(".jsonl") || !existsSync(logPath) || !statSync(logPath).isFile()) {
    return { ok: false, files: [], error: "--log must be an existing .jsonl file" };
  }
  const outDir = resolveInside(cwd, a.out);
  const lines = readLogLines(logPath, cwd);
  const facts = buildFacts(lines);
  const render = deps.render ?? renderChecked;
  const { markdown, check } = render(facts);
  if (!check.ok) return { ok: false, files: [], unmatched: check.unmatched, error: "claim check failed" };

  const date = nightDate(logPath, lines[0]?.event.ts);
  const known = new Set(lines.map((l) => l.line));
  const html = renderDashboard(facts, markdownToHtml(markdown, known), { log: lines, title: `Morning Report ${date}` });
  mkdirSync(outDir, { recursive: true });
  const mdFile = join(outDir, `${date}.md`);
  const htmlFile = join(outDir, `${date}.html`);
  const indexFile = join(outDir, "index.html");
  writeFileSync(mdFile, markdown);
  writeFileSync(htmlFile, html);
  writeFileSync(indexFile, indexHtml(outDir));
  const files = [mdFile, htmlFile, indexFile];
  log?.write({ agent: "nightEditor", event: "dashboard_written", data: { files } });
  return { ok: true, files };
}

function main(): number {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { log: { type: "string" }, out: { type: "string" } }, allowPositionals: false, strict: true });
  if (!values.log) throw new Error("missing required --log");
  const cwd = process.cwd();
  const r = runEditor({ log: resolveInside(cwd, values.log), out: resolveInside(cwd, values.out ?? "report"), cwd });
  console.log(JSON.stringify(r.ok ? { ok: true, files: r.files } : { ok: false, files: [], ...(r.unmatched ? { unmatched: r.unmatched } : {}), error: r.error }));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(main());
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    process.exit(1);
  }
}
