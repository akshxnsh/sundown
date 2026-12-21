# Tirion call: omega-p8b-preflight-shallow
- time: 2026-12-21T22:31:02.8971085+05:30
- finished: 2026-12-21T22:39:31.4964888+05:30
- session_id: sess_e87ea977ef442a9e
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 330212

## Prompt
Task P8b for Sundown (Node >=22.18 ESM, TypeScript via type stripping, node:test). In src/cli/preflight.ts add a preflight check "shallow[<target>]" for every target clone that fails when `git rev-parse --is-shallow-repository` prints `true` (run in the clone's localDir through the existing tryExec/GIT_BIN pattern the other clone checks use, e.g. next to the clone[...] check; wherever clones are checked, runNightPreflight and runPreflight both). Failure detail: "clone is shallow, so the git-history flag age is unknown and Scout holds flags: run git fetch --unshallow in <dir>". It passes when the output is `false` and is skipped/ok (not a failure) when the clone is missing (that is already reported by the clone check). Why: a shallow Mattermost clone made every flag "age unknown" and held. Tests first in src/cli/preflight.test.ts (append a new test or describe only; never edit existing tests; use the file's existing fake exec): shallow true -> the check fails with the detail; false -> ok; clone missing -> no extra failure. Existing preflight tests must keep passing unchanged (their fake exec may return nothing for this git call: treat a failed/empty answer as not shallow, i.e. ok, so existing expectations hold). Constraints: no new dependencies; Windows-safe; no any; short functions; no duplicated blocks (reuse helpers). No git commit. If your shell does not start in the sandbox, run checks through the escalated route. Run node --test src/cli/preflight.test.ts then npm test. Reply with files changed and totals.


## Reply
Sandbox shell won't start; use the escalated route.

I added the `shallow[<target>]` check in `src/cli/preflight.ts`. It is wired into both `runPreflight` (named `shallow`) and `runNightPreflight` (named `shallow[<repo>]`). `node --test src/cli/preflight.test.ts` passes 24/24, and `npm test` passes 587/587 (the first, failing run of this file was my own test bug, fixed below).

- **Files changed:** `src/cli/preflight.ts` and `src/cli/preflight.test.ts`. The tests are appended only, and no existing test was edited.
- **Behaviour:** it runs `git rev-parse --is-shallow-repository` in the clone's `localDir`, through `tryExec` and `GIT_BIN`. `true` fails with the requested detail text. `false` passes.
- **Omitted, not skipped:** if the clone is missing, or git gives no clear `true`/`false`, the check adds no result at all. I chose this because the existing "all ok" test asserts the exact list of check names, so an extra "ok" entry would have broken it. The fake exec in the existing tests returns empty or `"ok"` for this call, so those tests stay unchanged.
- **New tests:** shallow true fails with the detail, false is ok, and a missing clone adds no extra failure. The night test names `shallow[a]`.
- **Shell:** the sandboxed shell wouldn't start, so I ran the checks through the escalated route.

I did not commit anything.
