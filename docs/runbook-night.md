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

`node scripts/night.mjs --target grafana-go -- --night --until 07:00`. Note the wall-clock start time and the run id.

### One-command start (Windows)

From the Sundown folder in one PowerShell window you leave open all night:

```powershell
cd "C:\Coding Shuttle\Sundown"; .\scripts\start-night.ps1
```

`scripts/start-night.ps1` refuses to start (and says why) if the tree is dirty or behind `origin/main`. Then it sets `TIRION_HOME` (`C:\Coding Shuttle\.tirion-home-2`), `TIRION_WINDOWS_SANDBOX_MXC=off` (writes stay confined, reads and network are not) and `SUNDOWN_WORKSPACE_ROOT`, loads `SONAR_TOKEN` and `SLACK_WEBHOOK_URL` from the User environment if unset, runs `preflight --night` (any failure aborts), opens the recorder (`media\clips\night-<date>`), `watch.ts` and http://127.0.0.1:4400/ in their own windows, and runs `night.mjs` in the foreground with run id `night-<date>` and `--until` = now + 6.5 h. It prints the start time. Options: `-Until HH:MM`, `-Hours 6.5`, `-RunId`, `-Target`. `-DryRun` does the checks and prints what it would start, starting nothing. It refuses an end time under 6 h away unless `-AllowShort`.

The organic fill: `--night` reads `sundown.night.yml` (an ordered repo list of target names, `endTime`, `flagEstimateMin`) and ignores `--target`. Preflight checks every repo on the list up front (Docker image, clone present, origin, clean; Sonar token and Tirion sign-in once), and labels are ensured per repo at start. Check it yourself with `node src/cli/preflight.ts --night`. Scout scans repo 1, the crew clears its safe flags, then Scout moves to the next repo. No rescans, no waiting to fill time. The night stops at the end time or when the list runs out, and never starts a flag whose estimate (`flagEstimateMin`) would pass the end time. A flag already running is never interrupted. The Morning Report says why the night ended (`repos_exhausted`, `end_time`, `budget`, `limit_exhausted`, `error` or `stopped`, from the `night_end` log event). To add repos, add target names to the list.

Optional, in a second terminal: `node src/cli/watch.ts` and open http://127.0.0.1:4400/ for a live view (read-only, loopback only). Omega switches come from `sundown.omega.json` (all on); `SUNDOWN_OMEGA_OFF=1` in the environment of the start command runs the earlier path instead. The switches a night starts with are fixed in its `meta.json`, so a resume keeps them.

## One real unplug (for the video and the log)

Around hour 2, with a flag mid-edit (a `surgeon` or `court` step running), hard-kill the run process tree yourself (Task Manager, end process tree on the node process; not Docker). The supervisor restarts it with `resume`. Check the log shows `resume`/`supervisor_restart` and that steps already finished are skipped. With the switches on, a kill during a Court send-back pass resumes in that pass, and a kill during Scout's scan resumes at the next `examine-NNN` step. Screen-record this (OBS). This is the real pull-the-plug, on top of the scripted `make plug-test`.

Scripted version: in a **new** PowerShell window, `.\scripts\pull-plug.ps1`. It kills only the `node` process tree whose command line matches `src/cli/run.ts start` (never the supervisor `night.mjs`, never Docker), prints each pid it killed, waits 60 s (`-WaitSec`), shows the tail of the supervisor log and says whether a new `run.ts start` process came back (exit 0 restarted, 2 not yet, 1 nothing to kill). `-DryRun` only lists what it would kill, so you can rehearse it any time.

## During the night

Do not touch the target clone, the branch, or the forks. Do not merge anything. A `heartbeat` event appears every 10 minutes, also during a usage-limit wait; a gap longer than that in the log means the run is stuck. If it stops for good, look at `runs/<date>/<id>.supervisor.log` first.

## In the morning

1. Open `runs/<date>/report/index.html`; check every PR link opens and the SonarQube gate matches the PR.
2. Commit the official run. `.gitignore` keeps `runs/*` local (practice and trial runs) except folders named `runs/official-*/`. Copy the official run's folder: `cp -r runs/<date> runs/official-<date>`, then `git add runs/official-<date>` (log `<id>.jsonl`, report; no `.env`, no tokens). Do not edit the log by hand. Leave `runs/omega/` (checkpoints) uncommitted.
3. Publish the night: `node src/cli/publish.ts --log runs/<date>/<id>.jsonl`. It generates the report, pushes only the Pages branch (default `gh-pages`, via a temporary git worktree; your working tree and branch are untouched) with `runs/<date>/{index.html,log.html,<id>.jsonl,night.json}` plus the rebuilt root `index.html`, waits until `<pages-url>runs/<date>/index.html` is live (`--wait-sec 600`, `--poll-sec 15`; exit 3 on timeout), then posts `slack.txt` to Slack if `SLACK_WEBHOOK_URL` (an `https://hooks.slack.com/` url) is set; unset means "Slack skipped", not an error. Add `--dry-run` to do everything except the push and the Slack post. The repo is public, so the published log and report are public too. Exit codes: 2 bad arguments, 3 page not live, 4 Slack failed.
4. List the Omega run store if you want to see it: `npx @future-agi/omega workflow list --run-store runs/crew/<id>/omega/workflow-runs.json` (the store is unencrypted). A hard-killed process saves no record; the resumed one does.
5. Check main's SonarQube gate again after the commit.
6. Revoke the personal Sonar token (expires Jan 18) after the hackathon.
