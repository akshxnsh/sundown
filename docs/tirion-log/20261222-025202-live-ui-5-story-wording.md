# Tirion call: live-ui-5-story-wording
- time: 2026-12-22T02:52:02.8251792+05:30
- finished: 2026-12-22T02:52:42.0506545+05:30
- session_id: sess_61aa8aa73322bc66
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 93856

## Prompt
Task LV5 for Sundown (Node >=22.18 ESM TS, node:test). Rules: edit only src/watch/state.ts and src/watch/state.test.ts; do not touch run code; no commit; no new deps; no `any`. The shell tool does not work for you: do NOT run commands; the caller runs the tests.
Small wording fix in the `story` text built in finalize() of src/watch/state.ts for an ended run. Today it reads `The night is over (${reason}): N PRs ready, M held.` and for reason "run_summary" or "supervisor_end" that shows an internal name. New rule: when ended.reason is "run_summary" or "supervisor_end", write `The run is over: N PR(s) ready, M held.` with no parentheses; for any other reason write `The night is over (${reason with underscores replaced by spaces}): ...` (e.g. "end time", "repos exhausted"). Keep the singular/plural handling as it is. Update only the story tests from this branch that assert the old wording (they are the ones in src/watch/state.test.ts whose names start with "story:"), and add one test for the run_summary wording and one for "end_time" -> "end time". Do not edit any other test. Reply with files changed only.


## Reply
Files changed (tests not run, as instructed):
- `src/watch/state.ts`
- `src/watch/state.test.ts`
