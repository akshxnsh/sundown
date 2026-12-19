# Tirion call: t12g-verdict-reason-infra-retry
- time: 2026-12-19T22:22:29.9465750+05:30
- finished: 2026-12-19T22:25:48.1448890+05:30
- session_id: sess_4d59652a636628b1
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 335736

## Prompt
Trial night 12 had one flag held by Court (inlineLogDetailsNoScrolls) with no reason in the log: the `court_verdict` event carries only `{outcome}`, and the Morning Report could not say why. Two fixes:
1. src/agents/courtLoop.ts: the `court_verdict` log event must include `reason` (the verdict's reasonForSurgeon or a one-line summary of the failed checks, each check name plus the first 200 characters of its detail), `attempt`, and `failedChecks`. Make sure src/editor/facts.ts uses it as the held reason in the Morning Report instead of a generic text (look at how held reasons are extracted today).
2. Infra failures (checks flagged `infra`, e.g. Docker or network down, Sonar unavailable) must not hold the flag on first sight: in the loop, when a check fails with `infra`, wait 60 seconds (injectable sleep, tests use 0) and re-run the checks up to 2 more times before returning held; log each as event `infra_retry` with the check name. A Sonar timeout is not retried (it already waited).
Tests with fakes for both. Done check: `npm test` passes. Reply with test summary and changed files only.


## Reply
Add a facts test, then run the suite.
