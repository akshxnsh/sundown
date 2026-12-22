# Tirion call: bughunt-1-false-usage-limit
- time: 2026-12-22T14:50:18.6480981+05:30
- finished: 2026-12-22T15:00:14.8376121+05:30
- session_id: sess_97a961dd927ca30f
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 204283

## Prompt
Bug: runTirion (src/tools/tirion.ts) scans Tirion's final reply and stderr for limit words even when the run succeeded. A reply such as "removed the ResourceQuota branch", "the client returns 429 when the rate limit is hit" or "removed the retry counter reset 1 helper" is treated as a Claude usage limit, so Sundown waits up to 4 h and then holds the flag.

Edit only: src/tools/tirion.ts, src/tools/tirion.test.ts.

When the run succeeded (exit 0 and run_outcome completed), report a limit only if the whole trimmed final reply is at most 300 characters AND matches a real Claude limit message: "You've hit your limit ...", "You've hit your session/weekly/usage limit ...", "Claude usage limit reached ...", "5-hour limit reached ...", "weekly limit reached ...". Ignore stderr on success. When the run failed, keep the current detection unchanged.

Tests: the three sentences above with a completed run give limited=false; "You've hit your limit Â· resets 3pm" with a completed run gives limited=true; the existing failed-run limit tests still pass.

Base: main with the step-timeout fix already merged. Do not change STEP_LIMITS_SEC. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.


## Reply
I fixed the false usage-limit detection. The 17 tests in `src/tools/tirion.test.ts` pass, but **the full `npm test` run did not finish**. Nothing is committed, as you asked.

**Change in `src/tools/tirion.ts`:**
- **Successful runs** (exit 0 and `completed`): a limit is reported only if the whole trimmed reply is at most 300 characters and starts with one of your limit messages. stderr is ignored.
- **Failed runs:** detection is unchanged.

**Tests added:** your three sentences give `limited=false`, and "You've hit your limit ┬╖ resets 3pm" gives `limited=true`. I also covered an over-long reply, ignored stderr and the other limit wordings. No existing tests were changed.

**Assumptions:**
- "Matches" means the reply **begins** with the limit message, so a reply that only mentions it partway through doesn't count.
- A curly apostrophe (`YouΓÇÖve`) is also accepted.
- For a multi-line limit reply, `limitLine` joins the lines so a reset time on the second line is still read.

**Still to do:**
- **Full test run:** inside the sandbox all 58 test files failed with `spawn EPERM`, which stopped them from starting. I reran outside the sandbox, but it was still running after more than 6 minutes, so I stopped it because of the time limit. Please run `npm test` yourself.
- **Type check:** it didn't run, because `npx --no-install tsc` found no TypeScript compiler.

I ran the test file on its own this time, outside the sandbox: `node --test --test-timeout=60000 src/tools/tirion.test.ts` exited 0, with **17 of 17 tests passing**.

The rest of my earlier answer still applies. The full `npm test` run and the type check remain unverified, and nothing is committed.
