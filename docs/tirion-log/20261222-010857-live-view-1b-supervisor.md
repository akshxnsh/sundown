# Tirion call: live-view-1b-supervisor
- time: 2026-12-22T01:08:57.4588048+05:30
- finished: 2026-12-22T01:14:28.9561952+05:30
- session_id: sess_21233254b86a3356
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 522522

## Prompt
Task LV1b for Sundown (same repo rules as LV1: Node >=22.18 ESM TS, node:test, keep all uncommitted user edits, no run code changes, no commit, no new deps, no any, short functions). Amend the liveView server work you did in src/cli/watch.ts / src/watch/state.ts (read the current files first; LV1 may already be applied). New requirement from the pull-the-plug test: when the worker is killed, the supervisor scripts/night.mjs restarts it about 30-300 s later (backoff), resuming the SAME run. The page must show that as a crash / "worker down, restarting", then the resume on the same run, with the gap visible on the timeline, and must NEVER flip to idle ("No run in progress") or "Last run finished" while the night is still on.

Change the live rule so a run is live (view.live true) when it has not ended (no night_end, run_summary, or supervisor_end event in its log) AND any of: the existing fresh signals (log mtime, omega "running" store, live-tirion), OR a live supervisor: the file crew/<run>/night.lock holds JSON {pid,startedAt} whose pid is alive (process.kill(pid,0) in try/catch; EPERM counts as alive; make the liveness check injectable via opts.pidAlive for tests). Supervisor lock alive but nothing fresh => live with view.workerDown = true and liveReason "worker down, restarting". Also set view.workerDown = true when the last supervisor_restart event in the log is newer than the last non-supervisor event (the worker died and the supervisor is waiting out its backoff), and expose view.restart = { attempt, backoffSec, at } from that supervisor_restart event (data fields attempt, exitCode, signal, backoffSec, mode) or null. A supervisor_end event counts as ended (finishedAt = its ts). Stale log, no live supervisor lock, no end event => still idle (crashed, nobody restarting).

In src/watch/state.ts make sure the timeline shows a supervisor_restart line like "Worker down (exit <code>), restarting in <backoffSec>s (attempt <n>)" and that the resume afterwards shows on the same run id with the gap between the two timeline entries visible (timeline entries keep their ts); if these lines exist already keep them. Do not change run code or night.mjs.

Tests (append-only in src/cli/watch.test.ts and src/watch/state.test.ts): pull-the-plug sequence on one run id: (1) fresh log => live; (2) log goes stale, supervisor_restart event last, night.lock with injected-alive pid => live, workerDown true, restart.backoffSec set, NOT idle, no finishedAt; (3) a resume event appended => live, workerDown false, same runId, timeline contains both the restart line and the resume line; (4) stale log, no supervisor lock or dead pid, no end => idle; (5) supervisor_end => idle with finishedAt. Then run node --test on both files, npm test, and SUNDOWN_OMEGA_OFF=1 npm test (PowerShell: $env:SUNDOWN_OMEGA_OFF="1"; npm test). Reply with files changed and the totals only.


## Reply
Writing the tests hit a sandbox spawn error. I'll retry the command.

Edits are in, but the sandbox spawner is failing on every command. I'll retry once with the shell tool.

The sandbox won't start any process, so I'll rerun this one step with escalation.

Two existing tests compare the empty view shape exactly. I'll check them.
