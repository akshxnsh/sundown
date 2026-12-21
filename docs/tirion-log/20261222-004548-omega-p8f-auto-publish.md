# Tirion call: omega-p8f-auto-publish
- time: 2026-12-22T00:45:48.5468548+05:30
- finished: 2026-12-22T00:50:33.8164252+05:30
- session_id: sess_83d6fbd46243653b
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 361894

## Prompt
Task P8f for Sundown (Node >=22.18 ESM, node:test, no new dependencies, Windows-safe: node:path, no shell:true, no any). Edit ONLY scripts/night.mjs and add tests to scripts/night.test.mjs (append only; never edit an existing test). Do not touch src/cli/watch.ts, src/watch/*, src/report/nightJson.ts.

Goal: when a night finishes normally, the supervisor (supervise() in scripts/night.mjs) publishes the Morning Report by itself, so nobody has to run `node src/cli/publish.ts --log runs/<date>/<id>.jsonl` by hand.

Behaviour:
1. After the supervise() loop ends with reason "finished" (the run log has run_summary or run_end, existing finished() helper), and the run log does NOT contain a night_end event whose data.reason is "error" or "stopped" (read the log file like finished() does), run publish once: spawn `process.execPath src/cli/publish.ts --log <abs path of the run log from meta.logPath>` with cwd = the supervise cwd, env = process env (plus SLACK_WEBHOOK_URL, see 3), stdio captured and tee'd to the supervisor log like the child run output. Do NOT publish when reason is "stopped", "gave_up", "start_exit_2", or when the log's night_end reason is error/stopped (a crash or a supervisor restart never publishes; a restarted run that later finishes normally does publish once, at the end).
2. Never fail or hang the night: wrap the whole publish step in try/catch; give the publish child a hard timeout of 20 minutes (kill its process tree with the existing killTree); a non-zero exit, a spawn error or a timeout is logged via say() and emit("supervisor_publish", { ok: false, exitCode, reason }) and the supervisor's own exit code stays what it was (0). Success emits supervisor_publish { ok: true, exitCode: 0 } and say()s the page URL line publish.ts prints (just tee the output). Do the publish before the final supervisor_end emit and before the lock is removed, so a second copy cannot start during it, but never let it throw out of the finally.
3. SLACK_WEBHOOK_URL: if it is not set (or empty) in process.env and the platform is win32, read the User-level Windows variable via spawnSync of powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('SLACK_WEBHOOK_URL','User')" (no shell:true), trim, and pass it to the publish child's env only if non-empty. Never print or log its value. If still unset, publish.ts itself skips Slack.
4. Opt-out: `--no-publish` among night.mjs's own args (before the `--` separator) disables publishing; main() must pass it into supervise as an option (e.g. publish: false) and must not forward it to run.ts; update both usage strings to mention `[--no-publish]`. supervise() takes an injectable `publish` option (async (ctx) => { ok, exitCode }) for tests; the default implementation does the real spawn above. Keep the code in small functions, no duplicated blocks (reuse existing helpers), and update the header comment (publishes the report when the night finishes normally; --no-publish).

Tests (append to scripts/night.test.mjs, reuse the existing fake run.ts/plan helpers and style): (a) a finished run calls the injected publish once with the run log path; (b) with publish:false it is not called; (c) a run that ends via STOP file does not publish; (d) gave_up (restarts exhausted) does not publish; (e) an injected publish that throws or returns ok:false is logged as supervisor_publish ok:false and supervise() still returns 0; (f) a run whose log has night_end reason "error" plus run_summary does not publish. Existing tests must pass unchanged. If your shell does not start in the sandbox, run checks through the escalated route. Run node --test scripts/night.test.mjs then npm test. No git commit. Reply with files changed and totals.


## Reply
Publish step is in. I'm switching `main()` to pass `publish: false` for `--no-publish`, then I'll add the tests.

Shell doesn't start in the sandbox; using the escalated route.
