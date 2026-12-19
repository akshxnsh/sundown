# Tirion call: t9e-reset-only-fresh
- time: 2026-12-19T15:44:02.4817858+05:30
- finished: 2026-12-19T15:46:56.3266850+05:30
- session_id: sess_a9c1679460bf0e75
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 134549

## Prompt
Regression from the branch-reset change in src/agents/surgeon.ts (trial-night-07): Court's send-back loop (src/agents/courtLoop.ts) calls runSurgeon again with `retryReason` set, and the reset deleted the branch that already holds the Test Medic commit, so the retry removed the Test Medic's fixes and Court then failed behaviour forever. Fix: the stale-branch reset must run only on a fresh start, i.e. when `retryReason` is undefined. When `retryReason` is set, always reuse the existing branch as before (no reset). Add a test: runSurgeon with retryReason on a branch with a Test Medic commit keeps the branch and commit. Done check: `npm test` passes. Reply with test summary and changed files only.


## Reply
`npm test` passes: 219 of 219 tests. My first run had 2 failures, both Go build-cache "Access is denied" errors in the court tests. They cleared when I reran with `GOCACHE` set to `.gocache-tmp`.

- **Fix:** the stale-branch reset in `runSurgeon` now runs only when `retryReason` is undefined. When `retryReason` is set, the existing branch is reused, as before.
- **New test:** runSurgeon with `retryReason` on a branch holding a Test Medic commit keeps both the branch and that commit, and logs no `branch_reset`.

Changed files:
- `src/agents/surgeon.ts`
- `src/agents/surgeon.test.ts`

`npm test` passes with no pipe: 219 tests, 219 passed, 0 failed, exit code 0. I ran it with `GOCACHE` set to `.gocache-tmp`, because the first plain run hit Go build-cache "Access is denied" errors.

Changed files:
- `src/agents/surgeon.ts`
- `src/agents/surgeon.test.ts`
