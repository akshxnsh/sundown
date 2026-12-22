# Tirion call: step-limits-held-timeout-testfix
- time: 2026-12-22T12:31:35.2355681+05:30
- finished: 2026-12-22T12:32:03.1277936+05:30
- session_id: sess_2fc63e29bf86bc76
- resumed_from: sess_2fc63e29bf86bc76
- exit_code: 0
- estimated_usd_micros: 380954

## Prompt
One of your tests fails (the other 683 pass): src/crew/steps.test.ts "graph: a courtVerdict timeout with a PR open reports once, also when the PR url comes from the checkpoint".
    'held' !== 'failed'   at line 533
The sonar dep's error is caught by waitSonarWithInfraRetry, so the first run does not die: it hits the 0.05s limit and is held. Fix the test so the restart case really dies inside courtVerdict after courtCheck was checkpointed (so the second run has to take the PR url from the saved courtCheck result), for example by throwing from a dep that step calls without a try, or with the harness's existing die option. Change product code only if the test then shows a real bug. Edit only src/crew/steps.test.ts unless it does. Do not run any command, do not commit. Say in one line what you changed.


## Reply
I changed only `src/crew/steps.test.ts`: the restart case now throws from `flagGone` instead of `sonar`, so the first run dies inside `courtVerdict`, and it asserts that; I ran nothing and committed nothing.
