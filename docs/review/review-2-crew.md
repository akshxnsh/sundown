# Review 2: each crew agent and the Omega wiring (2026-12-19, main at 0059c9d)

Read-only review of `src/` (Scout, Surgeon, Test Medic, Court, Night Editor, Omega steps). No source was edited; every fix is a lean Tirion prompt in `prompts/next/r*.txt` (prepend `COMMON.txt`, same way as the T-prompts). Weights used (from `docs/decisions.md`): Tirion + SonarQube 25, Omega 25, both together 20, real-team trust 20, video 10.

## Do these first (they decide whether Sundown is judged well at all)

| # | Prompt | Why it matters |
| --- | --- | --- |
| 1 | `r1-limit-detect` | **Usage-limit handling is dead code.** `isLimitError`/`withLimitPause` exist, but `runTirion` never reports a limit and `tirionCall` passes no `resultError`, so on the Pro plan a limit mid-run is not paused. Worse, `runTirion` immediately retries "Continue the task" inside the limit window. Akshansh's hard requirement is "back off and wait, never fail". Also visible as `limit_pause` rows in the report (Omega: readable long log). |
| 2 | `r2a`, `r2b`, `r2c` | **Sundown's own SonarQube gate is ERROR** on `akshxnsh_sundown` main (new_reliability 4, new_security 4; 24 open issues: one CRITICAL bug `S2871` in `discover.ts:118`, 7 regex `S8786`, Dockerfile findings, 5 taint flows, `run.ts:423` log disclosure). Judges open this link; a product about SonarQube issues "found and fixed" cannot show a red gate. Split in three so Tirion stays under its stream-drop limit. |
| 3 | `r3a`, `r3b` | **Kill and resume is wrong inside Court and for held flags.** (a) `state.heldReason` is in memory only, so after a restart a held flag runs testMedic/court/report on a bogus result. (b) A kill after Test Medic's commit resumes Court at attempt 1, and the boundary check on the whole branch says "surgeon may not touch test files", so it sends back for nothing, resets to the wrong commit and restarts the retry budget. This is exactly the "no repeated work after restart" Omega criterion and the pull-the-plug test judges rerun. |

## Per agent, ranked

### Scout
1. `r5` Run no tests for a flag with no read site (today `recordBaseline` runs up to 6 test units and `decideFlag` then holds anyway; with 62 Grafana flags that burns the first hour). Rank by blast radius (files that read the flag) so the night finishes the most PRs; hold flags too large for a 15-minute Surgeon step. Records why in a `scout_rank` log event.
2. `r5` Capture the registry `Owner:` squad and carry it to the PR as "Suggested reviewer" (real-team trust).
3. Noted, not prompted: the issue-text model call in `decide.ts` is never reached in the real run (`runScout` passes no `readIssue` or `askModel`). That is fine for Grafana and Mattermost, which have no issue links, but the README must not claim Scout reads linked issues.

### Surgeon
1. `r1` (a half edit is no longer committed when Tirion hit the limit).
2. `r8` Cross-flag lessons: the prompt slot `Lessons from earlier flags` exists in `buildSurgeonPrompt` but nothing fills it. A tiny `lessons.jsonl` gives a visible "learns during the night" story for Omega's memory feature at low cost.
3. Fine as is: branch reset rules, regenerate-commit separation, excluded paths, session resume. Not changing.

### Test Medic
1. `r7` Prompt gets unbounded failure output; `noChanges` leaves a stale session file that the next send-back resumes; `git add -A` skips the exclusion rules Surgeon uses; no per-test summary for the PR.
2. `r6b` (Court side) enforces "do not weaken assertions", which today is only a sentence in the prompt.

### Court
1. `r3b` Resume-safe loop (above).
2. `r6a` New check `flagGone`: `git grep` for the flag on the branch (minus generated files and docs). Build and baseline tests can pass while a registration or string reference is left behind; a reviewer will find it, so Court should first.
3. `r6b` New check `testIntegrity`: counts removed vs added assertions and removed test functions in the test diff.
4. `r1` For the loop's inner calls: Surgeon, Test Medic and the reason writer all become limit-safe.
5. Noted: `decideVerdict` labels any all-infra failure "SonarQube result unavailable" (leftovers infra too). Cosmetic; the loop already writes the right detail.

### Night Editor
1. `r4` The `report` step only logs. PR bodies are created with placeholders (gate "pending", tests changed none, retries 0), so a reviewer sees wrong numbers. Write the real body, a "Court verdict" comment with the checks table, labels, and the held reason. This is the "real-team trust" 20 points.
2. `r9` Facts and report show "who did what" per flag and the headline "SonarQube caught N issues on our own PRs, M fixed after send-back" (facts only, claim-checked).

### Omega wiring (`omega.ts`, `steps.ts`, `crew.ts`, `run.ts`)
1. `r1`, `r3a`, `r3b` as above.
2. Known and documented: Omega has no durable tool journal, so an in-flight Tirion step re-runs on resume. Surgeon already resumes its saved Tirion session; `r3b` closes the same gap for Court.
3. Noted, not prompted: `defineCrew` is not used (the crew is plain data). The README should say plainly that roles and handoffs are Omega workflow steps with `handoff` log events, and not claim crew-delegation.

## Suggested order (about 60 to 90 minutes of Tirion time in total)

`r1` then `r3a` then `r3b` then `r2a`, `r2b`, `r2c` (after each, user pushes and checks the Sonar gate) then `r4`, `r6a`, `r5`, `r7`, `r6b`, `r9`, `r8`. If time is short before the Dec 21 official run: r1, r2a to r2c, r3a, r3b, r4 are the must-haves; the rest are polish.

Each prompt is one concern with its own test command and, where several files change, says which. If Tirion's stream drops, resume it and verify by tests, as before.
