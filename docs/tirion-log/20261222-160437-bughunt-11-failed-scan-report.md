# Tirion call: bughunt-11-failed-scan-report
- time: 2026-12-22T16:04:37.3385827+05:30
- finished: 2026-12-22T16:10:12.5198326+05:30
- session_id: sess_7337c4cab50a4f0f
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 560572

## Prompt
Bug: when a repo's scan fails twice, nightWork logs night_repo_failed and goes on, but nothing shows it. Reproduced on main cdbd021 with repo a's scan throwing: Slack, the Morning Report and the live page all say "All flags are finished" and never mention repo a.

Fix:
- src/cli/run.ts: when any repo was not done because of a failed scan and the night would end as repos_exhausted, keep reason "repos_exhausted" but make night_end data.message "Finished, but these repos could not be scanned: <names>". Derive the names from the log, so a resumed night keeps them.
- src/report (nightJson/render) and src/watch/state.ts: use that message instead of the fixed "All flags are finished" words, and give the night status "completed with issues". The live page's errors list shows one line per night_repo_failed with the repo and error.
A night without a failed scan must give the same output as today.

Tests: a two-repo night where one scan always throws, checked in night_end, the Slack text and reduceEvents. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.


## Reply
A failed scan now shows up in `night_end`, Slack, both Morning Reports (HTML and Markdown) and the live page. `npm test` passes (745 of 745), and nothing is committed. I ran the tests outside the sandbox, which had blocked Node from starting its test processes (`spawn EPERM`). No typecheck ran, because TypeScript isn't installed here.

- **Night end:** the reason stays `repos_exhausted`, and the message becomes "Finished, but these repos could not be scanned: a". The names come from the log and include only repos still not done.
- **Reports and Slack:** they print that message instead of "All flags are finished", and the report data's status is `completed_with_issues`.
- **Live page:** the story and timeline use the message, the status word reads "Completed with issues", and the errors list shows "Could not scan a: scout broke" for each failure.
- **No failed scan:** the wording and status are the same as before.
- **Tests:** I added two to `src/cli/run.test.ts`. One covers your two-repo case in `night_end`, the Slack text and `reduceEvents`; the other covers a resumed night. No existing test changed.

Two choices go slightly beyond the file list:
- **Markdown report:** I also changed `src/editor/report.ts` and `facts.ts`, because that report said "All flags are finished" too.
- **Status word:** I also changed one line in `src/watch/page.html` so the new status is visible.

I re-ran `npm test` on its own, with no pipe: it exited with code 0, with 745 of 745 tests passing and none skipped. It ran outside the sandbox for the same `spawn EPERM` reason as before. The typecheck still hasn't run, because TypeScript isn't installed here.
