/** The one plain sentence for each night_end reason, shared by the log, live page, reports and Slack. */
const END_WORDS: Record<string, string> = {
  repos_exhausted: "All flags are finished",
  end_time: "Work was left, but no new flag could finish before the end time",
  budget: "The budget cap was reached",
  limit_exhausted: "The usage limit ran out and did not clear",
  error: "The run stopped on an error",
  stopped: "The run was stopped",
};

export function endWords(reason: string): string | undefined {
  return Object.hasOwn(END_WORDS, reason) ? END_WORDS[reason] : undefined;
}

const SCAN_FAILED = "Finished, but these repos could not be scanned: ";

/** The night_end message of a night that used up its list but could not scan some repos. */
export function scanFailedMessage(repos: string[]): string {
  return SCAN_FAILED + repos.join(", ");
}

export function isScanFailedEnd(reason: unknown, message: unknown): message is string {
  return reason === "repos_exhausted" && typeof message === "string" && message.startsWith(SCAN_FAILED);
}

/** endWords, except that a night with a failed scan speaks through its own night_end message. */
export function nightEndWords(reason: string, message: unknown): string | undefined {
  return isScanFailedEnd(reason, message) ? message : endWords(reason);
}
