# Tirion call: step-limits-sufficient
- time: 2026-12-22T15:04:55.0411036+05:30
- finished: 2026-12-22T15:06:54.9512233+05:30
- session_id: sess_953a5e4e1e052062
- resumed_from: sess_953a5e4e1e052062
- exit_code: 0
- estimated_usd_micros: 1125503

## Prompt
Follow-up to your last change. The owner asks: "Give each crew member sufficient time". Every step keeps a limit, but a normal slow case must not hit it.

Make exactly these changes:
1. src/crew/steps.ts STEP_LIMITS_SEC: surgeon 2500 (three 600 s Tirion tries plus the 600 s regenerate command), testMedic 1900 (three 600 s Tirion tries), courtVerdict floor 3000. courtCheck (1500) and court (2700) floors and DEFAULT_STEP_LIMIT_SEC (300) stay.
2. src/agents/court.ts DEFAULT_SONAR_WAIT_SEC: 600 -> 1200. A real run got an OK gate after 587 s and others gave up at 600 s. A target's own sonarWaitSec still overrides it.
3. src/crew/steps.ts stepLimitsFor: the default sonar wait must come from DEFAULT_SONAR_WAIT_SEC (no second hard-coded number), and courtVerdict = max(floor, sonar + build + 1800), which covers a full recheck after Test Medic (build and 600 s tests), two 300 s leftover scans and the Sonar wait. courtCheck = max(floor, build + 1500) and court = max(floor, courtCheck + courtVerdict) stay as they are.
4. Update comments, docs that state these numbers (check README.md and docs/, but never docs/tirion-log/), and the expected values in existing tests. Do not otherwise weaken any test and do not loosen any check or quality gate: an unfinished or failed Sonar gate must still never pass.

5. Also close the gap you reported: in src/agents/surgeon.ts, a step that hits its limit after Tirion has returned can still regenerate and commit. Call throwIfStopped() before each git add/commit and after the regenerate command returns. Add a test in src/agents/surgeon.test.ts that aborts during the regenerate command and shows no commit of generated files follows.

The caller runs npm test outside your sandbox, so do not spend time on tests that fail there with spawn EPERM. Do not commit.


## Reply
I made the limit changes and closed the Surgeon commit gap; nothing is committed.

| Limit | Before | Now |
|---|---|---|
| Surgeon | 1300 s | 2500 s |
| Test Medic | 1300 s | 1900 s |
| Sonar wait (default) | 600 s | 1200 s |
| `courtVerdict` floor | 2400 s | 3000 s |

- **Court limits:** `stepLimitsFor` now takes its default wait from `DEFAULT_SONAR_WAIT_SEC` and adds 1800 s to the Sonar wait and build time. With default settings, `courtVerdict` is therefore 3300 s (above the floor) and `court` is 5100 s.
- **Targets:** only `kubernetes` sets its own `sonarWaitSec` (3600), so the other targets get the new 1200 s.
- **Surgeon:** it now checks for a stopped step before each `git add` and commit, and after the regenerate command returns. I added the test for an abort during that command.
- **Docs:** I found no current numbers to update in README.md or `docs/`. I updated the comment in `src/targets/config.ts` and the expected values in the existing tests. No check or quality gate changed.

**Checks:** the limit and Sonar default tests pass (7 of 7), and `surgeon.ts`, `steps.ts` and `run.ts` import cleanly. I didn't run the new Surgeon test, since it needs `git` calls that fail here with `spawn EPERM`; your `npm test` run will cover it.

**Still open:** the regenerate command isn't killed when a step times out. The step waits at most 60 s for it, so a longer run could still write files into the repo folder after cleanup, while the next flag is using it. It can no longer commit them.
