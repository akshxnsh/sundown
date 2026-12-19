// Specific send-back reason for the surgeon (see docs/PLAN.md).
import type { Check } from "./court.ts";
import type { NewLogEvent } from "../log.ts";

const DETAIL_MAX = 300;
const REASON_MAX = 1200;

const failedChecks = (checks: Check[]): Check[] => checks.filter((c) => !c.passed && !c.skipped);

/** Deterministic reason: one line per failed check, every sonar issue key verbatim. */
export function fallbackReason(checks: Check[]): string {
  return failedChecks(checks)
    .map((c) => {
      const keys = c.sonarIssueKeys?.length ? ` [sonar issue keys: ${c.sonarIssueKeys.join(", ")}]` : "";
      return `${c.name}: ${c.detail.slice(0, DETAIL_MAX)}${keys}`;
    })
    .join("\n");
}

function buildPrompt(flag: string, failed: Check[], diffStat?: string): string {
  const blocks = failed.map((c) => {
    const keys = c.sonarIssueKeys?.length ? `\nSonar issue keys: ${c.sonarIssueKeys.join(", ")}` : "";
    return `Check ${c.name} failed:\n${c.detail}${keys}`;
  });
  return [
    `A code editor removed the feature flag "${flag}" and the change failed review.`,
    "",
    ...blocks,
    "",
    `Diff stat:\n${diffStat ?? "(none)"}`,
    "",
    "Write at most 120 words of instructions to the code editor. Name the exact file, identifier or issue key to fix. Include no code and no apology.",
  ].join("\n");
}

export async function writeReason(o: {
  flag: string;
  checks: Check[];
  diffStat?: string;
  askModel?: (prompt: string) => Promise<string>;
  log: { write(event: NewLogEvent): unknown };
}): Promise<string> {
  const failed = failedChecks(o.checks);
  const fallback = fallbackReason(o.checks);
  let reason = fallback;
  let source: "model" | "fallback" = "fallback";
  if (failed.length && o.askModel) {
    try {
      const text = (await o.askModel(buildPrompt(o.flag, failed, o.diffStat))).trim();
      const keys = failed.flatMap((c) => c.sonarIssueKeys ?? []);
      if (text.length > 0 && text.length < REASON_MAX && keys.every((k) => text.includes(k))) {
        reason = text;
        source = "model";
      }
    } catch {
      // model unavailable: keep the deterministic reason
    }
  }
  o.log.write({ agent: "court", event: "send_back_reason", flag: o.flag, data: { source, reason } });
  return reason;
}
