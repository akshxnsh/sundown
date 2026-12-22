// Writes the real Court result onto a pull request: body, "Court verdict" comment and labels. Ready: marks the draft PR ready. Held: comments, labels, then closes it (branch kept). Never merges.
import { execFileSync } from "node:child_process";
import { buildPrBody } from "../agents/court.ts";
import { GIT_BIN } from "../tools/bins.ts";
import type { TargetAdapter } from "../targets/adapter.ts";
import type { createGithub } from "../tools/github.ts";
import type { CourtVerdict, LogEvent, QueueEntry, SurgeryResult } from "../types.ts";
import { indexRepos } from "../logRepo.ts";
import { safeRef } from "../validate.ts";
import type { NewLogEvent } from "../log.ts";

export interface NumstatRow { path: string; added: number; removed: number }

export interface PrReportDeps {
  github: Pick<ReturnType<typeof createGithub>, "updatePullRequestBody" | "commentOnPullRequest" | "addLabels" | "markReady" | "closePullRequest">;
  /** Records a non-fatal problem (default: ignored). */
  warn?: (message: string) => void;
  repo: string;
  repoDir: string;
  baseBranch: string;
  adapter: TargetAdapter;
  generatedPaths?: string[];
  /** `pr.bodyFooter` from the target config. */
  bodyFooter?: string;
  /** Run id for the hidden re-run marker. */
  runId?: string;
  /** Run log events so far (used for the send-back section). */
  events: () => { event: string; flag?: string; data?: unknown }[];
  /** Overridable in tests; default reads `git diff --numstat base...branch`. */
  numstat?: (repoDir: string, base: string, branch: string) => NumstatRow[];
}

export function gitNumstat(repoDir: string, base: string, branch: string): NumstatRow[] {
  const out = execFileSync(GIT_BIN, ["diff", "--numstat", `${safeRef(base)}...${safeRef(branch)}`, "--"], { cwd: repoDir, encoding: "utf8", windowsHide: true });
  const rows: NumstatRow[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (m) rows.push({ path: m[3]!, added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  return rows;
}

const oneLine = (s: string, max = 200) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const cell = (s: string) => oneLine(s).replace(/\|/g, "\\|");

/** One line per send_back for this flag, with the SonarQube issue keys. */
export function sendBackLines(events: { event: string; flag?: string; data?: unknown }[], flag: string, repo?: string): string[] {
  const index = indexRepos(events as LogEvent[]);
  const mine = events.filter((e, i) => e.flag === flag && (!index.many || repo === undefined || index.repos[i] === repo));
  const reasons = mine.filter((e) => e.event === "send_back_reason").map((e) => (e.data as { reason?: unknown } | undefined)?.reason);
  return mine
    .filter((e) => e.event === "send_back")
    .map((e, i) => {
      const d = (e.data ?? {}) as { attempt?: number; failedChecks?: string[]; sonarIssueKeys?: string[] };
      const keys = d.sonarIssueKeys?.length ? ` (SonarQube: ${d.sonarIssueKeys.join(", ")})` : "";
      const checks = d.failedChecks?.length ? d.failedChecks.join(", ") : "checks failed";
      const r = reasons[i];
      const why = typeof r === "string" && r.trim() ? `: ${oneLine(r)}` : "";
      return `- Attempt ${d.attempt ?? i + 1}, failed ${checks}${keys}${why}`;
    });
}

export async function reportOnce(
  d: PrReportDeps,
  c: { entry: QueueEntry; surgery: SurgeryResult; verdict: CourtVerdict },
  log: { write(event: NewLogEvent): unknown },
): Promise<{ flag: string; outcome: CourtVerdict["outcome"]; prUrl: string | null }> {
  const flag = c.entry.flag;
  const out = { flag, outcome: c.verdict.outcome, prUrl: c.verdict.prUrl ?? null };
  // The "report" log event is the durable marker: it covers a kill between the report and the step checkpoint.
  const reported = d.events().some((e) => {
    const data = e.data as { outcome?: unknown; prUrl?: unknown } | undefined;
    return e.event === "report" && e.flag === flag && out.prUrl !== null && data?.prUrl === out.prUrl && data.outcome === out.outcome;
  });
  if (reported) return out;
  const { closed } = await reportToPullRequest(d, c);
  log.write({ agent: "nightEditor", event: "report", flag, data: { outcome: out.outcome, prUrl: out.prUrl, ...(closed !== undefined ? { closed } : {}) } });
  return out;
}

export async function reportToPullRequest(
  d: PrReportDeps,
  c: { entry: QueueEntry; surgery: SurgeryResult; verdict: CourtVerdict },
): Promise<{ updated: boolean; closed?: boolean }> {
  const { verdict, entry, surgery } = c;
  const prNumber = verdict.prUrl ? Number(/\/pull\/(\d+)/.exec(verdict.prUrl)?.[1]) : Number.NaN;
  if (!Number.isInteger(prNumber) || prNumber < 1) return { updated: false };
  const base = { repo: d.repo, number: prNumber };

  const rows = (d.numstat ?? gitNumstat)(d.repoDir, d.baseBranch, surgery.branch);
  const sonar = verdict.checks.find((k) => k.name === "sonar");
  const sendBacks = sendBackLines(d.events(), entry.flag, entry.repo);
  const tail = `\n## What Court sent back\n${sendBacks.length ? sendBacks.join("\n") : "- nothing"}\n${entry.owner ? `\nSuggested reviewer: ${entry.owner}\n` : ""}`;
  const body = buildPrBody({
    flag: entry.flag,
    evidence: entry.evidence,
    filesChanged: rows.map((r) => `${r.path} (+${r.added} -${r.removed})`),
    linesRemoved: rows.reduce((n, r) => n + r.removed, 0),
    linesAdded: rows.reduce((n, r) => n + r.added, 0),
    testsKept: entry.baselineTests,
    testsChanged: rows.map((r) => r.path).filter((p) => d.adapter.isTestFile(p)),
    gate: sonar ? sonar.detail : "no SonarQube result",
    retries: Math.max(0, verdict.attempt - 1),
    tirionSessionId: surgery.tirionSessionId,
    outcome: verdict.outcome === "ready" ? "ready" : "held",
    review: { adapter: d.adapter, repoDir: d.repoDir, changedPaths: rows.map((r) => r.path), ...(d.generatedPaths ? { generatedPaths: d.generatedPaths } : {}) },
    tail,
    ...(d.bodyFooter ? { bodyFooter: d.bodyFooter } : {}),
    ...(d.runId !== undefined ? { runId: d.runId } : {}),
  });
  await d.github.updatePullRequestBody({ ...base, body });

  const table = [
    "## Court verdict",
    "",
    `Outcome: ${verdict.outcome} (attempt ${verdict.attempt})`,
    "",
    "| Check | Passed | Detail |",
    "| --- | --- | --- |",
    ...verdict.checks.map((k) => `| ${k.name} | ${k.passed ? "yes" : "no"} | ${cell(k.detail)} |`),
  ];
  await d.github.commentOnPullRequest({ ...base, body: table.join("\n") });
  await d.github.addLabels({ ...base, labels: ["sundown", "needs-human-review"] });

  // Set only for a held verdict: whether the close went through.
  let closed: boolean | undefined;
  if (verdict.outcome === "held") {
    await d.github.commentOnPullRequest({ ...base, body: `Held: ${verdict.reasonForSurgeon ?? "Court held this flag."}` });
    await d.github.addLabels({ ...base, labels: ["sundown-held"] });
    const failed = verdict.checks.filter((k) => !k.passed).map((k) => `${k.name}: ${oneLine(k.detail, 80)}`).join('; ');
    const why = verdict.reasonForSurgeon?.trim() || failed || "Court held this flag.";
    try {
      await d.github.closePullRequest({ ...base, comment: `Sundown closed this PR automatically because Court held it: ${why}\nThe branch is kept.` });
      closed = true;
    } catch (e) {
      closed = false;
      d.warn?.(`could not close PR ${prNumber}: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (verdict.outcome === "ready") {
    try {
      await d.github.markReady(base);
    } catch (e) {
      d.warn?.(`could not mark PR ${prNumber} ready: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { updated: true, ...(closed !== undefined ? { closed } : {}) };
}
