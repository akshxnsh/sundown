# Tirion call: bughunt-13-held-pr-report
- time: 2026-12-22T16:18:12.0446105+05:30
- finished: 2026-12-22T16:19:22.1032018+05:30
- session_id: sess_910803fdc466a32e
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 

## Prompt
Bug: for a held flag the Morning Report says "No pull request opened" / "Pull request: None opened", although Court opened a PR and then closed it (seen: CAInjectorMerging, PR 7). Cause: src/report/view.ts (summary, prRow, flagView `pr`) assumes only ready flags have a PR, and nothing in the log records the close.

Fix, small:
- src/cli/prReport.ts: reportToPullRequest also returns whether closePullRequest succeeded, and reportOnce adds `closed: true|false` to the data of its "report" event for a held flag.
- src/report/nightJson.ts: NightFlag gets prClosed (true, false, or null when not recorded), from the flag's last "report" event, by (repo, flag).
- src/report/view.ts: a held or failed flag with a prUrl or prNumber shows it linked. prClosed true: "#7, closed by Sundown (branch kept)". false: "#7, still open, not ready to merge". null: "#7, state not recorded". The summary says the same instead of "No pull request opened". A flag with no PR keeps today's words. Ready flags are unchanged.
Do not change Slack (held flags are a count there) or the live page (no PR links on held rows, by design).

Tests: the three states plus no PR, in view output; reportOnce records closed true and false. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.


## Reply

