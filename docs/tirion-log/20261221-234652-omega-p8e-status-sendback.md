# Tirion call: omega-p8e-status-sendback
- time: 2026-12-21T23:46:52.1173204+05:30
- finished: 2026-12-21T23:49:14.9197594+05:30
- session_id: sess_6f51eff349d9812b
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 164794

## Prompt
Task P8e for Sundown (Node >=22.18 ESM, TypeScript via type stripping, node:test). In src/report/nightJson.ts, buildNightJson passes `heldCount > 0 || count > 0 || sendBacks > 0` to statusOf as the "issues" flag, so a night where Court sent a flag back and the flag then ended ready reads "completed_with_issues". The owner wants that to read "completed". Change it so a send-back alone is NOT an issue: issues = held/not-ready flags (heldCount > 0) or recovered interruptions (count > 0) only. Remove the now-unused sendBacks variable if nothing else uses it (check). Tests first: append a NEW test to src/report/nightJson.test.ts (never edit an existing test; reuse its existing helpers such as mk and the log-row format): a log with one flag that gets a send_back (attempt 1) and then a court_verdict outcome "ready" (and a run_summary, no interruptions gap, no held flag) must give status "completed"; and a second new test that the same log plus a held flag still gives "completed_with_issues". The existing tests must pass unchanged; if one cannot, stop and report it, do not edit it. Constraints: no new dependencies, no any, Windows-safe, no duplicated blocks, no git commit. If your shell does not start in the sandbox, run checks through the escalated route. Run node --test src/report/nightJson.test.ts src/cli/report.test.ts then npm test. Reply with files changed and totals.


## Reply
A send-back on its own no longer makes a night read "completed_with_issues". The check now passes: `node --test src/report/nightJson.test.ts src/cli/report.test.ts` ran 17 tests with 0 failures and exit 0.

The earlier failure was not a code problem. The sandboxed shell couldn't start (`CreateProcessSecurityEnvironment failed`), so the tests never ran there. I reran the check through the escalated route, outside the sandbox. The earlier `npm test` run, also escalated, passed 589 tests.

**What changed**
- **`src/report/nightJson.ts`:** the issues flag passed to `statusOf` is now `heldCount > 0 || count > 0`. I kept the `sendBacks` variable because `runOf` still uses it for `run.sendBacks`.
- **`src/report/nightJson.test.ts`:** I appended two tests and edited no existing ones.
  - A flag that gets a send-back and then ends ready gives status "completed".
  - The same log plus a held flag gives "completed_with_issues".
