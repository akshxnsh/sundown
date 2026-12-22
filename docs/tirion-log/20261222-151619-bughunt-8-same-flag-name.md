# Tirion call: bughunt-8-same-flag-name
- time: 2026-12-22T15:16:19.3215106+05:30
- finished: 2026-12-22T15:24:15.0693459+05:30
- session_id: sess_0c06ade8200d51e6
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 1632654

## Prompt
Bug: two repos in one night can each have a flag with the same name. Every reader of the run log keys by flag name only, so they are merged. Reproduced with repo a flag "shared" held by Court and repo b flag "shared" ready: the Morning Report showed one entry, repo a, "ready" (the held one is reported as ready); the live page showed repo b "ready" and "0 held"; run_summary counted 7 queued of 9.

Fix in the readers. Do not change the log format or the writers. A night works repos one after another, so the repo of a log event is data.repo when present, else the latest night_repo_start data.repo, scout_rank data.target or run_start data.target before it in the file. Key every per-flag structure by (repo, flag):
- src/editor/facts.ts buildFacts (byFlag, queued, settled, queueLeft); add `repo` to FlagFacts.
- src/report/nightJson.ts (scanRepos repoOfFlag, forFlag, runOf queuedFlags). When a flag name occurs in two repos, its slug and anchor include the repo so they stay unique.
- src/watch/state.ts (flags map, open/started step keys, examined entries, graphFlag). src/watch/page.html: find the current flag's row by repo and flag, and show the repo next to a name that occurs twice.
- src/cli/run.ts summarize: count per repo. The night's run_summary is the sum over repos, not a set of flag names across repos.
Single-repo logs must give the same output as today.

Tests: a two-repo night log with the same flag name, one held and one ready, checked in buildFacts, buildNightJson, reduceEvents and run_summary. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.
Base: main with the step-timeout fix and the live page fix already merged. Do not change STEP_LIMITS_SEC.


## Reply
Two repos with the same flag name are now kept apart by the log readers. `npm test` passes, 734 of 734, and nothing is committed. I didn't run a type check because TypeScript isn't installed here.

The log format, the writers and `STEP_LIMITS_SEC` are unchanged.

**The four readers you listed**
- **How the repo is worked out:** the rule you gave is in one new file, `src/logRepo.ts`, which the readers share.
- **`buildFacts` and the Morning Report data:** they key by (repo, flag). `FlagFacts` has a new `repo` field, and a name that appears in two repos gets slugs like `a-shared` and `b-shared`.
- **Live page:** each repo's flag has its own row, the current row is matched by repo and flag, and the repo is shown next to a repeated name.
- **`run_summary`:** a night's counts are now the sum of the per-repo counts.

**Other places with the same merge, also fixed**
- The written report and dashboard show `repo / flag` for repeated names.
- A PR body lists only its own repo's Court send-backs (`src/cli/prReport.ts`).
- The live page's graph data picks the flag from the right repo (`src/cli/watch.ts`).

**Tests:** I added `src/logRepo.test.ts` and one night test in `src/cli/run.test.ts`, covering your case of one flag held and one ready. No existing test was changed. The page's row labels have no direct test, and I didn't check them in a browser.

**Assumptions**
- A log that names only one repo still keys by flag name alone, so it behaves as before.
- The test run had to go outside the sandbox, because the sandbox blocked Node from starting the test processes (`spawn EPERM`). Auto's reviewer approved it.

I re-ran `npm test` on its own after the last change, and it exited 0 with 734 of 734 tests passing, so the result above stands. It ran outside the sandbox again because of the `spawn EPERM` block.

Nothing is left to finish and no test fails. The 12 changed files (10 modified, 2 new) are uncommitted, as you asked. There was still no type check.
