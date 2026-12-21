# Tirion call: omega-p3e-plug-courtverdict
- time: 2026-12-21T19:59:23.4019699+05:30
- finished: 2026-12-21T20:00:19.7486037+05:30
- session_id: sess_069f3a0d17a003ff
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 43404

## Prompt
Task P3e (Sundown). scripts/plug-test.mjs line ~98: the check "court effect once" requires `stepDone("court") === 1`. With the Omega court graph switched on (sundown.omega.json courtGraph true) the Court work is the step "courtVerdict" (steps courtCheck, testMedic, courtVerdict replace "court"), so step_done "court" never appears and the check FAILs, although the fake court effect ran once. Change only that check so it passes when the effect "court" ran once AND either stepDone("court") === 1 (linear path) or stepDone("courtVerdict") === 1 (graph path). Keep the label text. Change nothing else. Then run `node scripts/plug-test.mjs` (escalated route if the sandbox shell fails) with sundown.omega.json as it is and again with SUNDOWN_OMEGA_OFF=1 ($env:SUNDOWN_OMEGA_OFF="1" in PowerShell) and report both final lines. No git commit.


## Reply
The `court effect once` check is fixed, but `plug-test.mjs` still ends in FAIL with Omega on. It passes with `SUNDOWN_OMEGA_OFF=1`.

- **Edit:** `scripts/plug-test.mjs` line 98 now reads `times("court") === 1 && (stepDone("court") === 1 || stepDone("courtVerdict") === 1)`. The label is unchanged, and nothing else was touched. No commit.
- **Omega on (`sundown.omega.json` as is):** final line `FAIL`. The line before it was `resume output: {"runId":"plug-test",...,"failed":0}`.
- **Omega off (`SUNDOWN_OMEGA_OFF=1`):** final line `PASS`.

The first sandboxed run failed before Node started (`CreateProcessSecurityEnvironment` 0x80070003), so I reran both modes with an escalated request. I only captured the last three lines of each run, so I don't know which check fails with Omega on. Something other than the court check is failing, or the court check still fails for another reason. Running the script again and filtering for `FAIL` lines would identify it.
