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
