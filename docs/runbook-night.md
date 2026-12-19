# Night runbook (official 6-hour run)

Not source code: steps for Akshansh. Rules: agents run unattended at least 6 hours, with a log (https://www.wemakedevs.org/hackathons/nightshift/rules). A staged or faked log means disqualification, so everything below produces real evidence.

## Before the start (30 minutes)

1. Land the run-loop prompts first (`docs/review/review-3-enhancements.md`: e1a, e1b, e4a, e4b, e2a, e2b, e3). Until e1b exists, pick `--flags` high enough: about 35 minutes per flag means 12 or more for six hours.
2. Windows: Settings, System, Power: Screen and Sleep both set to Never while plugged in. Plug the charger in. Close other heavy apps. Docker Desktop running, WSL not needed.
3. Free disk: at least 20 GiB on the drive that holds the clones and Docker.
4. Run the preflight: `node src/cli/preflight.ts --target grafana-go` (after e2a). Fix every FAIL.
5. Main must be green on SonarQube Cloud before the run starts; do not start with a red gate.
6. Pro plan timing: start the run so the 5-hour usage window resets once mid-run (you planned this). The run waits on limit errors and logs `limit_pause`; do not stop it for those.

## Start

`node scripts/night.mjs --target grafana-go ` (after e2b; add `-- --min-hours 6.5` once e1b has landed). Note the wall-clock start time and the run id.

## One real unplug (for the video and the log)

Around hour 2, with a flag mid-edit (a `surgeon` or `court` step running), hard-kill the run process tree yourself (Task Manager, end process tree on the node process; not Docker). The supervisor restarts it with `resume`. Check the log shows `resume`/`supervisor_restart` and that steps already finished are skipped. Screen-record this (OBS). This is the real pull-the-plug, on top of the scripted `make plug-test`.

## During the night

Do not touch the target clone, the branch, or the forks. Do not merge anything. If it stops for good, look at `runs/<date>/<id>.supervisor.log` first.

## In the morning

1. `node src/cli/verifylog.ts runs/<date>/<id>.jsonl` must say chain OK and a span of at least 6 hours.
2. Open `runs/<date>/report/index.html`; check every PR link opens and the SonarQube gate matches the PR.
3. Commit `runs/<date>/<id>.jsonl` and the report (no `.env`, no tokens). Do not edit the log by hand.
4. Check main's SonarQube gate again after the commit.
5. Revoke the personal Sonar token (expires Jan 18) after the hackathon.
