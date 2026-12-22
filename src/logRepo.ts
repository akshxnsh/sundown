// Which repo a run-log event belongs to. A night works repos one after another and two repos can each have a
// flag with the same name, so readers key per-flag data by (repo, flag).
import type { LogEvent } from "./types.ts";

export interface RepoIndex {
  /** True when the log names two or more repos; only then does the repo take part in a flag's key. */
  many: boolean;
  /** The repo of each event, in log order; null when the log has not named one yet. */
  repos: (string | null)[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** data.repo when present, else the latest night_repo_start data.repo or scout_rank / run_start data.target before the event. */
export function indexRepos(events: readonly LogEvent[]): RepoIndex {
  const named = new Set<string>();
  let current: string | null = null;
  const repos = events.map((e) => {
    const d = (e?.data && typeof e.data === "object" ? e.data : {}) as Record<string, unknown>;
    const own = str(d.repo);
    const marker = e?.event === "night_repo_start" ? own : e?.event === "run_start" || e?.event === "scout_rank" ? str(d.target) : null;
    if (marker) {
      current = marker;
      named.add(marker);
    }
    // Unflagged events may use data.repo for a GitHub slug, so only flagged ones count as naming a repo.
    if (own && e?.flag) named.add(own);
    return own ?? current;
  });
  return { many: named.size > 1, repos };
}

/** A single-repo log keys by the flag name alone, so events logged before the repo was named still join their flag. */
export function flagKey(many: boolean, repo: string | null | undefined, flag: string): string {
  return many ? `${repo ?? ""}\u0000${flag}` : flag;
}
