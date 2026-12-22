# Tirion call: bughunt-5-log-after-kill
- time: 2026-12-22T14:50:18.4353004+05:30
- finished: 2026-12-22T15:01:33.7800400+05:30
- session_id: sess_daa02277aaa250a7
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 383123

## Prompt
Bugs: (1) a kill in the middle of a log write leaves a half line; readLog (src/log.ts) then throws on every resume. (2) scripts/night.mjs never publishes or archives if ANY night_end with reason error/stopped exists, even when a later restart finished the night.

Edit only: src/log.ts, src/editor/facts.ts, scripts/night.mjs, and their tests.

1. readLog and readLogLines skip lines that do not parse (keep line numbers correct in readLogLines).
2. createRunLog.write starts on a new line if the file does not end with one.
3. normalLog in night.mjs looks only at the LAST night_end event.

Tests: log with a half last line reads, and the next write is intact; night_end error followed later by night_end repos_exhausted publishes.

Base: main with the step-timeout fix already merged. Do not change STEP_LIMITS_SEC. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.


## Reply
I re-ran the log and facts tests on their own: 14 of 14 passed with exit 0.

I didn't separately re-run the `scripts/night.mjs` tests with their own exit status. Their evidence is still the full run's summary of 692 passed and 0 failed, made after the last edit. Nothing has changed since, and nothing is committed.

The check still listed as failing never ran any tests. Node rejected my flag name (`bad option: --test-isolation=none`, exit 9), so it was my command error and not a code failure. The same two test files then passed with the correct flag, `--experimental-test-isolation=none`: 14 of 14, exit 0.

Both bugs are fixed, and the last full `npm test` run showed 692 passed and 0 failed. Nothing is committed, as you asked.
