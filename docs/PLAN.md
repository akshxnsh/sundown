# Sundown: final Night Shift plan

Dec 18, 2026 · @Akshansh Singh

## Verdict

Keep the idea; don’t change it completely. Sundown can reach the top finalists, but only with the fixes in this plan. As first pitched it scores about 67 realistic; with this plan the target is about 80 realistic and 90 ceiling.

Why it’s worth keeping:

- **Rare chore.** Stale feature flag removal isn’t on the organisers’ list of examples, so it won’t blend in with dozens of tech-debt, dependency and triage bots.
- **Sonar’s own bet.** Gitar’s first product automated flag cleanup, and Sonar bought Gitar in May 2026.
- **Real code.** Gitaly and Mattermost are large production Go codebases, not toy repos.
- **Best tier is reachable.** Every code change can go through Tirion, and every pull request can be locked until the SonarQube gate passes.

The one reason to switch ideas: if Tirion can’t run headless (`tirion --prompt`) inside an Omega worker and resume after a kill. Test this first thing on Dec 19. If it fails by Dec 19 midday, switch to your backup idea; don’t fight it for two days.

| Criterion | Max | Before | Target (realistic) |
| --- | --- | --- | --- |
| Tirion and SonarQube | 25 | 16 | 20 |
| Omega | 25 | 16 | 21 |
| Both tools together | 20 | 13 | 18 |
| Would a team leave it running | 20 | 15 | 17 |
| Demo video | 10 | 7 | 9 |
| Total | 100 | 67 | 85 if everything lands, about 80 allowing for slips |

## Rules and qualification

Fail any one of these and Sundown isn’t judged. Each line says how Sundown meets it and where the proof lives. Source: the [Night Shift page](https://www.wemakedevs.org/hackathons/nightshift).

| Rule | How Sundown meets it | Proof |
| --- | --- | --- |
| Built with Tirion as the main coding tool | Write most of Sundown’s TypeScript with Tirion. List every other AI tool (including Claude) in the README. | Tirion session history; 15–20 s build clip in the video |
| SonarQube Cloud connected, gate passing on main | Connect Sundown’s repo on day 1, default gate, never loosened | SonarQube Cloud project link |
| Agents run on Omega, 6+ hours unattended, with a log | Official night run on Omega with no human touch. Approvals off, per-step time limits, nothing asks a question. | Timestamped run log in the repo |
| Pull-the-plug test | Omega’s durable run store and worker resume the run; Tirion resumes its half-done session | Video segment, plus `make plug-test` for judges |
| Demo video, 3 min or less | Shows Tirion building Sundown, the agents working, and the pull-the-plug test | Video link |
| Public GitHub repo started during the hackathon | Sundown repo created Dec 17–19. Gitaly and Mattermost forks are only targets. | Repo creation date |
| Own code, forks or samples only | Forks of open-source projects; nothing sent upstream; no secrets in the repo | `.env.example` only |
| README and feedback form | README says what each agent does and how to run it; feedback form on Tirion and Omega submitted | README; form receipt |
| Both tools used | Tirion builds and edits; Omega runs the crew | Whole project |

**Rules to note:**

- WeMakeDevs checks the pull-the-plug test on every submission, and judges rerun it themselves for top finalists.
- Answering an agent’s question counts as touching it and breaks the 6-hour count.
- Teams can win one cash prize plus a bonus.

**Confirm in the WeMakeDevs Discord on Dec 19:** that “repo started during the hackathon” means Sundown’s repo, and that agents working on forks of older open-source repos is fine.

## The chore and target repos

Sundown removes stale feature flags from real Go code overnight and opens one pull request per flag for a person to review in the morning.

A flag is an on/off switch around new code. Once a flag has been on for everyone, the switch and the old “off” path are dead code, and nobody goes back to delete them. Every release adds more.

**Evidence the chore is real:**

- Uber’s Piranha has removed [around two thousand stale flags](https://www.uber.com/blog/piranha/). Use this figure; drop the unsourced “AutoClean, 16,000” line.
- [Gitar’s first product](https://www.sonarsource.com/blog/more-feature-flags-less-tech-debt/) automated flag cleanup pull requests, and [Sonar acquired Gitar](https://sonarsource.com/company/press-releases/sonar-acquires-gitar/) on May 21, 2026.
- Both target repos mark flags for later removal, and their teams remove them by hand.

| Repo | Role | Language | Flags (Dec 18) | Notes |
| --- | --- | --- | --- | --- |
| Grafana (fork `sundown-grafana`) | First target, demo and judge kit (replaces Gitaly, Dec 19) | Go backend, TypeScript frontend | 42 flags on by default, 30 of them GA, 24 of those older than 12 months | Two adapters (Go and TypeScript) on one repo. Flags are in `pkg/services/featuremgmt/registry.go`; generated files are rewritten by `make gen-feature-toggles` (about 8 s warm). See `docs/targets/grafana.md`. |
| Mattermost server (fork `sundown-mattermost`) | Second target | Go server, TypeScript web app | 28 on by default; many carry a `FEATURE_FLAG_REMOVAL` note | Server Go only. Flags the web app reads are held for a person. Server tests need Postgres only (Docker, measured). See `docs/targets/mattermost.md`. |

**Rules for the targets:**

- Sundown never sends anything upstream. Every pull request’s base is the fork’s own main.
- Sundown never adds fake flags.
- Each target fork lives on GitHub under `akshxnsh`, so pull requests default to the fork and not to upstream. Gitaly is dropped; its SonarQube project `akshxnsh_sundown-gitaly` stays unused.
- Sundown core is stack-agnostic: core plus per-target adapter config in `sundown.targets.yml`. Shipped adapters: Go and TypeScript. Grafana exercises both, Mattermost exercises Go.
- If Mattermost’s tests can’t run on WSL2 by the Dec 20 trial, swap in another real open-source Go repo with on-by-default flags and a lighter test setup. Pick it on Dec 19 as a standby.

## Agents and handoffs

Five agents run as one Omega crew, one flag at a time. Court can send a flag back to Surgeon up to 2 times; after that the flag is held.

| Agent | Job | Allowed to touch | Hands on |
| --- | --- | --- | --- |
| Scout | Reads the flag file and each flag’s linked issue, then applies the repo’s own removal rule. Records the tests that pass with the flag forced on. | Read-only | Queue entry: flag, evidence, baseline test list, or “held” with reason |
| Surgeon (Tirion) | `tirion --prompt` in a fresh worktree on branch `sundown/<flag>`. Keeps the “on” path, deletes the “off” path and the flag. | Non-test source files | Branch, diff summary, Tirion session id |
| Test Medic (Tirion) | A second Tirion session that fixes tests which switched the flag | `*_test.go` only | Same branch, tests updated |
| Court | Five checks (next section). Opens the pull request into the fork’s main and waits for the SonarQube gate. | Read-only, plus opening the pull request | “Ready” with links, or back to Surgeon with reasons, or “held” |
| Night Editor | Writes the Morning Report from the run log only | Report file and Discord post | Morning Report |

**Why these count as agents, not one script with labels:**

- Scout decides whether to queue or hold, and records why.
- Surgeon and Test Medic reason about code through Tirion.
- Court decides between ready, retry and hold, and writes a specific reason Surgeon acts on.
- Night Editor turns the log into a story and must admit failures.

**Hard boundaries:** Test Medic can’t edit non-test files, Surgeon can’t edit tests, and Court and Scout can’t edit code. Each boundary is enforced by checking the diff’s file list, and a breach is logged and sends the flag back.

## Tirion and SonarQube loop (Best tier)

The aim is the Best tier: every code change goes through Tirion, and nothing can merge until SonarQube passes it. The platform enforces the merge lock, not Sundown.

**While building Sundown:**

- Write Sundown with Tirion. Record at least one session where Tirion’s checks catch an issue and it gets fixed.
- Sundown’s repo is on SonarQube Cloud with the default gate, green on main. Keep the issue history visible (issues found and fixed during the build).

**During the night, for each flag:**

1. Surgeon edits through Tirion. Test Medic edits tests through a second Tirion session. Nothing else edits code.
2. Court opens a pull request from `sundown/<flag>` into the fork’s own main. The free SonarQube Cloud plan analyses main and pull requests into main, but not bare branches.
3. On the fork’s main, the SonarQube quality gate is a required status check, so GitHub keeps the merge button locked until it’s green.
4. Court reads that pull request’s gate result. Red means back to Surgeon with the SonarQube issue keys and messages, in a new Tirion prompt.
   **Parallel (2026-12-19):** Court pushes and opens the PR right after Surgeon (and again after Test Medic), starts waiting for the gate for that exact head commit, and runs its local checks (build, tests, leftovers, flag gone) while it waits. Both results are combined: all green is ready; any failure sends back once with every failure in one prompt; past the retry limit is held. The one exception: if the build itself fails, Court sends back at once without waiting for Sonar. A Sonar result for any other commit is never accepted, and a gate that never reports is held with the reason logged. The early PR is a draft: marked ready on a ready verdict, closed with the held reason on a held one.
5. Every send-back is logged with the issue keys, so it shows up in the report and the video.

**Court’s five checks, in order:**

1. Boundaries: the diff only touches files that agent is allowed to touch.
2. Build: `go build ./...` passes.
3. Behaviour: the tests Scout recorded with the flag forced on all still pass, plus the tests of every touched package.
4. Leftovers: no code is left that only the removed path used (helpers, constants, fixtures), using a dead-code check such as staticcheck’s unused-code rule. This gives SonarQube-style findings a real chance to fire, since removals are mostly deletions and the gate alone will usually be green.
5. SonarQube gate on the pull request: green.

Sundown never merges. A person merges in the morning, and GitHub won’t let them merge a red pull request either.

## Omega usage

Omega owns the crew, the handoffs, the saved progress, the schedule, the budget and the memory. Sundown writes no checkpoint system of its own.

| Omega feature | How Sundown uses it |
| --- | --- |
| Crew (`defineCrew`, task `context`) | Five tasks; each task’s `context` takes the previous task’s output, so the handoffs show in Omega’s log |
| Durable runs (`DurableRunController` + `FileDurableRunStore`) | Every step saved to disk by Omega. Each flag is a run goal submitted with `controller.submit`. |
| Worker recovery (`DurableRunWorker`) | After a kill, the worker picks the run back up and skips finished steps |
| Coding agent as a worker (cookbook recipe 52) | Surgeon and Test Medic built on this recipe with `tirion --prompt` |
| Schedule | The night starts from Omega’s schedule at 11 PM, not by hand |
| Shared USD budget | One spending cap for the whole night; the report shows spend per flag |
| Omega Memory | Per-repo lessons, such as how Gitaly’s tests switch flags or which helpers usually orphan. Surgeon and Test Medic read them on the next flag. |

**Restart rules:**

- The Tirion session id is part of Surgeon’s saved step output, so after a restart Tirion continues the same half-done edit.
- Every step is safe to run twice. A flag always gets the same branch and pull request, so a rerun reuses them.
- On restart, the log prints which steps were skipped and which step resumed.

Check these API names against the Omega docs and recipe 52 on Dec 19; they’re taken from Omega’s README.

## Trust and verification

A team would leave Sundown running because it can’t merge, can’t touch upstream, and every claim it makes can be checked.

- **Never merges.** It opens pull requests only, and GitHub blocks merging any pull request whose SonarQube gate is red.
- **Follows each repo’s own rule.** Scout only queues flags that are on by default and meet the repo’s removal note or linked issue. Everything else is held with the reason.
- **Holds when in doubt.** It holds flags the web app reads, flags whose issue is still open, and anything that fails twice.
- **Behaviour check you can rerun.** The pull request lists the exact tests that passed with the flag on before the change and still pass after it.
- **Reviewable pull requests.** Each one is a single flag with a short description: evidence, lines removed, files touched, tests changed, gate result, retries, and the Tirion session id.
- **Safe to stop.** You can kill it at any point and restart. Nothing is duplicated.
- **No secrets in the repo.** Keys come from `.env`; the repo ships `.env.example`.
- **Stays inside the night.** Per-step time limits and the Omega budget mean a stuck step becomes “held”, never a hang.

## Morning Report

The report is a static dashboard page that Night Editor generates from the run log at about 6 AM. It’s published on GitHub Pages, and a Markdown copy is saved in the repo. It’s judged on being clear, useful, honest and fun, and the prize is AirPods 5 on top of any cash prize.

**Structure:**

1. **Top line.** For example: “Overnight: 6 pull requests ready, 1,240 dead lines removed, 2 held, 1 failed. $3.10, 6h 14m.” Use the real numbers.
2. **Sunset notices, one per removed flag.** For example: “`gpg_signing`, on for everyone since v16.2. 122 call sites removed across 16 files. Gate green on the first try.” Include the pull request link.
3. **Held, with evidence.** The specific reason, such as “the web app reads it” or “issue #123 still open”.
4. **What went wrong.** Timestamped and specific: the crash and restart, each send-back with the SonarQube issue or test that caused it, time lost, and anything Sundown got wrong. This section is required, not optional.
5. **Tonight’s queue.** The flags left for the next run.

**Honesty rules:**

- Night Editor writes only from the run log. Before posting, every number and claim is checked against the log, and anything unmatched is cut.
- Every line links to a log line or a pull request.
- If a night had no failures, it says what was risky instead.

**Dashboard, built for the demo:**

- **Static HTML only.** One generated file per night plus an index of nights. No server or database, so it can’t break during judging.
- **Night timeline.** A horizontal bar of the whole run, one segment per flag, coloured ready, held or failed. The crash and restart appear as a marked gap, with the steps skipped on resume. This is the shot for the video.
- **Summary tiles.** Pull requests ready, dead lines removed, flags held, flags failed, cost, run time.
- **Flag cards.** Each card is a sunset notice with the diff size, tests kept, SonarQube gate result, retries, and links to the pull request and log lines.
- **“What went wrong” panel** at the top, not buried.
- **Scope cap.** Build it on Dec 21 in at most 3 hours, from the Dec 20 trial log. If time runs short, ship the Markdown report and add the timeline only.

## Day-by-day timeline

The official 6-hour run starts Dec 21 at 11 PM, and Dec 22 night is the spare. Each day has a gate: if it isn’t met, the fallback in Risks applies.

| Day | Build | Gate by end of day |
| --- | --- | --- |
| Dec 19 (Sat) | Morning: create the repo and connect SonarQube. Test `tirion --prompt` inside an Omega worker (recipe 52), kill it, and confirm resume. Ask the repo-rules question in Discord. Afternoon: Surgeon and Court on one Gitaly flag, pull request into the fork’s main, required SonarQube check. Record the build clip. | Midday: Tirion resumes after a kill (else switch idea). Night: one Gitaly flag goes all the way to a gated pull request. |
| Dec 20 (Sun) | Test Medic, Scout, durable run store and worker, Omega Memory. Set up Mattermost’s database and tests on WSL2. Pick a standby Go repo. 2-hour trial night from 11 PM. | Trial night survives one manual kill and logs real work on both repos |
| Dec 21 (Mon) | Fix trial issues. Night Editor and Discord report. Judge kit (`make plug-test` in Docker). README draft. Official run from 11 PM via Omega’s schedule. | Run started on schedule with nothing waiting on you |
| Dec 22 (Tue) | Review the run, open the pull requests, write the report, fix bugs. Record the video’s segments. Redo the night only if the official run failed. | 6+ hour log committed; Morning Report posted |
| Dec 23 (Wed) | Edit the video (3 min or less). Finish the README and tool list. Feedback form. X and LinkedIn posts. Submit by 8 PM, not 11:59 PM. | Submitted with 4 hours to spare |

The pull-the-plug test for the video is done on a separate short run, never on the official 6-hour run.

## Demo video script

The video is 2:55 and covers the three required shots: Tirion building Sundown, the agents working, and the pull-the-plug test.

| Time | Shot | Point it makes |
| --- | --- | --- |
| 0:00–0:15 | “Sundown removes stale feature flags overnight.” A before-and-after diff of one Gitaly flag. | The chore, in the first 10 seconds |
| 0:15–0:35 | Tirion writing part of Sundown (Court’s SonarQube check); Tirion’s check flags an issue and fixes it | Built with Tirion; issue found and fixed |
| 0:35–1:00 | Omega’s schedule starts the crew; Scout’s queue with evidence; the log filling up | Omega crew and handoffs |
| 1:00–1:40 | One flag’s trip: Surgeon via Tirion, Test Medic, Court’s checks, the pull request with a red SonarQube gate, back to Surgeon, then green | Best tier, with a real send-back |
| 1:40–2:20 | Kill the process mid-edit. Restart. The log shows skipped steps, and Tirion resumes the same session. | Pull-the-plug test |
| 2:20–2:45 | Morning Report in Discord; the pull request list with locked merge buttons; the 6-hour log’s first and last lines | Trust, and the 6-hour run |
| 2:45–2:55 | Repo link and SonarQube link | Where to check it |

If no natural red gate happens, show a real send-back from Court’s leftovers check instead. Never stage a fake failure.

**Required by the rules** (miss one and Sundown isn’t judged):

- [ ] Tirion building the project: Tirion writing part of Sundown’s code
- [ ] The agents at work: the Omega crew running, handoffs visible in the log
- [ ] The pull-the-plug test: kill mid-job, restart, finished steps not redone
- [ ] Both tools visible (Tirion and Omega), with SonarQube shown too
- [ ] 3 minutes or less

**Shots that earn points:**

- [ ] The chore in the first 10 seconds: a before-and-after diff of a stale flag
- [ ] A SonarQube issue found and fixed, during the build or as a night send-back
- [ ] Best-tier loop: pull request gate red, back to Tirion, then green, merge button locked until then
- [ ] Tirion resuming the same half-done edit after the kill
- [ ] Proof of the 6-hour run: first and last log timestamps
- [ ] The Morning Report dashboard
- [ ] Repo and SonarQube links at the end

### Clip recording plan

The build chat records each clip at the task where it happens, so nothing has to be staged on Dec 22–23. Clips go in `media/clips/` (gitignored, kept locally), named after the clip id.

**How clips are recorded:**

- **Terminal clips** (Tirion, the run log, kill and restart): recorded with `asciinema` inside WSL, then rendered to video with `agg` and `ffmpeg`. The build chat starts and stops these itself.
- **Browser and desktop clips** (GitHub pull requests, SonarQube, the dashboard): recorded with OBS on Windows. The build chat asks Akshansh to press record and stop, or drives OBS by screen control if he allows it.
- Every clip is at least 2× longer than its slot in the video, so there’s room to cut.
- Before recording, the terminal font is enlarged and secrets are hidden. Never show `.env`, tokens or sign-in screens.

| Clip | What to capture | When (task) | How | Video slot |
| --- | --- | --- | --- | --- |
| V1 | Before-and-after diff of one Gitaly flag in the pull request | T9 | OBS | 0:00–0:15 |
| V2 | Tirion writing Court’s SonarQube check; a quality issue flagged and fixed | T9 or T12 | asciinema | 0:15–0:35 |
| V3 | SonarQube Cloud page for Sundown: issues found and fixed, gate green | T21 | OBS | 0:15–0:35 (inset) |
| V4 | Omega schedule starting the crew; Scout’s queue with evidence; log filling | T16 or T20 | asciinema | 0:35–1:00 |
| V5 | One flag’s trip: Surgeon, Test Medic, Court’s checks | T16 | asciinema | 1:00–1:40 |
| V6 | Pull request with gate red, send-back, then green; merge button locked | T12 or T16 | OBS | 1:00–1:40 |
| V7 | Kill during Surgeon, restart, skipped steps listed, Tirion resumes the same session | A separate short run after T13 (redo after T19) | asciinema | 1:40–2:20 |
| V8 | Morning Report dashboard: timeline with the restart gap, tiles, cards, “What went wrong” | T21 | OBS | 2:20–2:45 |
| V9 | Pull request list with locked merge buttons; first and last lines of the 6-hour log | T21 | OBS + asciinema | 2:20–2:45 |
| V10 | Repo link and SonarQube link on screen | T22 | Title card | 2:45–2:55 |

Never record the pull-the-plug test during the official 6-hour run. A kill there would break the unattended count.

## Submission checklist

Submit by Dec 23, 8 PM IST. The hard close is 11:59 PM.

- [ ] Public GitHub repo, created during the hackathon
- [ ] README: what each agent does, how to run it, how to run `make plug-test`, a list of every AI tool used to build it (Tirion first, then others such as Claude), and the models the agents use
- [ ] SonarQube Cloud project link, gate green on main
- [ ] Run log with 6+ hours of unattended work, timestamped, committed to the repo
- [ ] Demo video, 3 minutes or less, with all three required shots
- [ ] Judge kit: Docker setup, one Gitaly flag, automatic kill and restart, prints skipped steps; works with an API key
- [ ] Links to the fork pull requests and the Morning Report
- [ ] Feedback form on Tirion and Omega
- [ ] X and LinkedIn posts before close (social media prize)
- [ ] Star Omega on GitHub (bonus draw)
- [ ] No keys or secrets anywhere in the repo or the log

## Risks and fallbacks

The top risk is Tirion headless resume. Everything else has a fallback that keeps Sundown in the running.

| Risk | Sign | Fallback |
| --- | --- | --- |
| Tirion can’t run headless in an Omega worker or resume after a kill | The Dec 19 midday test fails | Switch to the backup idea that day |
| Tirion asks for approval or hits a sign-in rate limit at night | A step waits past its time limit | Approvals off; per-step time limits; API-key fallback; the flag is held and the run moves on |
| No SonarQube gate result | Court gets nothing back | Pull requests into the fork’s main only; never rely on branch analysis |
| Mattermost tests won’t run on WSL2 | The Dec 20 trial fails on Mattermost | Swap to the standby Go repo picked on Dec 19 |
| Night runs out of flags early | The queue empties before 6 hours | The queue covers both repos with margin; check Scout’s count on Dec 20 |
| Judges can’t rerun the pull-the-plug test | The kit fails on a clean machine | Test `make plug-test` in a fresh container on Dec 21 |
| Laptop sleeps or WSL2 stops overnight | Gaps in the log | Disable sleep; plugged in; Windows updates paused; test during the trial night |
| Too much scope for one person | Behind the daily gate | Cut in this order: Omega Memory lessons, the second repo’s extras, report polish. Never cut Court or the plug test. |
| Omega API names differ from this plan | Recipe 52 or the docs disagree | Follow the docs; keep the same roles |

## Prizes and differentiation

The main target is Best use of Tirion ($1,000), with Best use of both tools ($1,500) within reach if the Best tier lands. On top of that, aim for the Best Morning Report bonus.

| Prize | Fit | What wins it |
| --- | --- | --- |
| Best use of both tools ($1,500) | Possible | Best tier fully working; the tie-breaker is the “work together” score |
| Best use of Tirion ($1,000) | Strongest | Tirion in the build and as the only thing that edits code; a chore Sonar bought a company for |
| Best use of Omega ($1,000) | Weaker | Durable runs, recipe 52, schedule, memory and budget all visibly used |
| Best Morning Report (AirPods 5) | Strong | Sunset notices plus an honest “What went wrong” section |
| Best social media post (keyboard) | Cheap to enter | One X post and one LinkedIn post with the video clip |

**Standing out at the shortlist:**

- Say “stale feature flags” in the README’s first line and the video’s first 10 seconds, so Sundown isn’t read as another tech-debt bot.
- Lead with one real number: dead lines removed from a GitLab component overnight.
- Show Tirion resuming a half-done edit after the plug is pulled. Most teams will only show finished steps being skipped.
- Mention the Gitar link once, with its source.

## Build handoff

The build chat is Claude driving Tirion through a shell on Akshansh’s machine. Tirion writes all of Sundown’s code; Claude writes the prompts, runs commands, reads results and steers.

**Working rules for the build chat:**

- Tirion writes every source file of Sundown. Claude doesn’t write Sundown’s code itself, except tiny config fixes, and logs any it does.
- Every Tirion call runs headless (`tirion --prompt "..."`) from the WSL terminal. Each prompt and Tirion’s reply are appended to `docs/tirion-log/` with a timestamp, as evidence for rule 1.
- One task at a time from the task list. A task isn’t done until its done check passes.
- Commit after every passing done check, with a message naming the task.
- Claude stops and asks Akshansh for: sign-ins and tokens, approving downloads and installs, every push to GitHub, any change to the SonarQube gate or GitHub settings, and a review at each milestone (M1 to M5).
- If a fact in this doc turns out wrong against the real docs, the real docs win. Note the change in `docs/decisions.md`.
- Record the 15–20 s build clip during task T6 or T7.

**Recording:** the build chat records clips V1–V10 at the tasks listed in the clip recording plan (Demo video script section). When a clip’s task is done, it records the clip before moving on and ticks it off in that plan.

## Day-1 checks

Check these against the real docs and code before writing anything. They decide the design, and this plan assumed several of them. Write each answer in `docs/decisions.md`.

| # | Question | Where to check | If the answer is no |
| --- | --- | --- | --- |
| C1 | Does `tirion --prompt` run fully headless, with approvals off, and print a session id? | Tirion docs and `tirion --help` | Find the flag; if there’s none, switch idea |
| C2 | Can a Tirion session be resumed by id after its process is killed? | Tirion docs; a test kill | Surgeon restarts the flag from its saved branch instead; still passes the plug test, but weaker |
| C3 | What do Omega’s `DurableRunController`, `FileDurableRunStore`, `DurableRunWorker` and `defineCrew` look like today? | Omega docs and repo | Use whatever Omega’s durable equivalent is |
| C4 | What does cookbook recipe 52 show for running a coding agent as a worker? | Omega cookbook | Wrap Tirion as a plain Omega tool step |
| C5 | Can a single crew run as a durable run, with steps saved per task? | Omega docs; a test kill | One durable run per flag, with crew tasks as steps |
| C6 | How do schedules and Omega Memory work in the TypeScript API? | Omega docs | Start by cron; skip Memory (lowest priority) |
| C7 | Is “Vortex” a real Tirion mode, and how is it turned on? | Tirion docs | Drop it from the pitch |
| C8 | Where are Grafana’s flags defined, and how do tests run with a flag forced on? (Answered in `docs/targets/grafana.md`.) | Grafana repo | Scout reads flag files directly |
| C9 | Same for Mattermost’s server flags, and what its server tests need to run (Answered in `docs/targets/mattermost.md`: Postgres only.) | Mattermost repo | Use the standby Go repo |
| C10 | What SonarQube Cloud API returns a pull request’s quality gate status? | SonarQube Cloud API docs | Read the GitHub check result instead |
| C11 | Does SonarQube Cloud analyse pull requests in Grafana and Mattermost forks on the free plan with automatic analysis, or does it need a CI scan? | SonarQube Cloud docs; one test PR | Add a GitHub Actions scan job |
| C12 | Organisers: is Sundown’s repo the one that must start during the hackathon, with older forks as targets? | WeMakeDevs Discord | Ask for their guidance and follow it |

## Environment setup

Everything runs inside WSL2 Ubuntu on Akshansh’s Windows laptop. Steps marked (A) need Akshansh.

1. WSL2 Ubuntu up to date; the laptop set to never sleep while plugged in; Windows updates paused until Dec 24. (A)
2. Node.js 22.18 or newer, Go (the version the targets’ `go.mod` files require), Git, Docker (for Mattermost’s database and the judge kit), `gh` CLI, staticcheck.
3. Tirion installed from its official source; signed in, or an API key set. (A)
4. Omega packages installed in the repo: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` (confirm names in check C3).
5. Connect the desktop app folder `~/nightshift` (WSL path) to the build chat. (A)
6. GitHub: create a public repo `sundown`; import Gitaly as `sundown-gitaly` (an import, not a fork) and fork Mattermost server as `sundown-mattermost`. (A approves)
7. SonarQube Cloud: one organisation with three projects (Sundown, Gitaly import, Mattermost fork); default gate. On both target repos, set branch protection on main so the SonarQube check is required. (A approves)
8. `.env` (never committed) holds: GitHub token, SonarQube token, the agents’ model API key, an optional Tirion API key, and an SMTP or Discord webhook if used. The repo ships `.env.example` with names only.

**Recording tools:** `asciinema`, `agg` and `ffmpeg` in WSL for terminal clips; OBS Studio on Windows for browser and desktop clips (A installs OBS and sets the output folder to `~/nightshift/sundown/media/clips`).

**Machine limits to respect:** at most one target-repo build or test run at a time, since Gitaly and Mattermost are large. Keep the night queue sequential.

## Repo layout and data contracts

Sundown is one TypeScript project on Node 22. The layout and types below are the starting point; adjust them only to fit Omega’s real API, and note any change in `docs/decisions.md`.

```
sundown/
  src/
    crew.ts            # Omega crew: five tasks, context handoffs
    run.ts             # durable controller, store, worker, schedule
    agents/scout.ts  surgeon.ts  testMedic.ts  court.ts  nightEditor.ts
    targets/gitaly.ts  mattermost.ts   # flag file parsing, build/test commands per repo
    tools/tirion.ts  git.ts  github.ts  sonar.ts  gotest.ts  staticcheck.ts
    log.ts             # timestamped JSON-lines run log
    types.ts           # contracts below
  report/              # dashboard generator + template
  judge-kit/           # Dockerfile, plug-test script
  runs/                # run logs and reports (committed)
  docs/decisions.md  docs/tirion-log/
  .env.example  README.md  sonar-project.properties
```

**Contracts (`src/types.ts`):**

```ts
type Repo = "gitaly" | "mattermost";

interface QueueEntry {
  repo: Repo; flag: string;
  decision: "queued" | "held";
  evidence: string[];            // links: flag file line, issue, version
  baselineTests: string[];       // tests passing with the flag forced on
  holdReason?: string;
}

interface SurgeryResult {
  branch: string;                // sundown/<flag>
  tirionSessionId: string;
  filesChanged: string[]; linesRemoved: number; linesAdded: number;
}

interface CourtVerdict {
  outcome: "ready" | "retry" | "held";
  attempt: number;               // 1..3
  checks: { name: "boundaries" | "build" | "behaviour" | "leftovers" | "sonar";
            passed: boolean; detail: string; sonarIssueKeys?: string[] }[];
  prUrl?: string; reasonForSurgeon?: string;
}

interface LogEvent {
  ts: string;                    // ISO time
  runId: string; flag?: string;
  agent: "scout" | "surgeon" | "testMedic" | "court" | "nightEditor" | "system";
  event: string;                 // e.g. step_start, step_done, send_back, resume, skip
  data?: unknown; costUsd?: number;
}
```

The run log (`runs/<date>/log.jsonl`) is the only source for the report and the dashboard.

## Build tasks

There are 22 tasks in five milestones, built in order. Each one ends with a done check that passes or fails; Akshansh reviews at the end of each milestone.

**M1: Proof (Dec 19, by midday)**

- [ ] T1 Environment setup steps 1–5. Done: `node -v`, `go version`, `tirion --version` and `docker ps` all work in WSL.
- [ ] T2 Day-1 checks C1, C2, C3, C4. Done: answers in `docs/decisions.md`.
- [ ] T3 Spike: an Omega durable worker runs one step that calls `tirion --prompt` on a scratch file; kill it mid-step and restart. Done: the log shows the step resumed, not redone. If this fails, stop and switch idea.

**M2: One flag, end to end (Dec 19)**

- [ ] T4 Repo scaffold, SonarQube connected, gate green on main. Done: SonarQube project shows a passing gate.
- [ ] T5 Setup steps 6–7 and checks C8, C10, C11. Done: a hand-made test pull request in `sundown-grafana` shows a SonarQube gate result, and the merge button is blocked while it’s pending.
- [ ] T6 `log.ts`, `types.ts`, `tools/tirion.ts` (logs every prompt). Done: a unit test writes and reads back a log event.
- [ ] T7 Surgeon for one Grafana Go flag (hand-chosen: `rememberUserOrgForSso`, trial removal verified by hand). Done: branch `sundown/<flag>` passes `go build ./pkg/services/authn/...` and `go test ./pkg/services/authn/authnimpl/sync/`, and `make gen-feature-toggles` leaves no diff. Then repeat with the TypeScript adapter on `otelLogsFormatting` or the easier `inlineLogDetailsNoScrolls`.
- [ ] T8 Court checks 1–3 (boundaries, build, behaviour). Done: Court passes the T7 branch and fails a deliberately broken copy.
- [ ] T9 Court opens the pull request and reads the SonarQube gate (check 5). Done: one real gated pull request in `sundown-grafana`.

**M3: Full crew on Omega (Dec 20)**

- [ ] T10 Scout for Grafana, including the baseline test list. Done: the queue lists Grafana’s on-by-default GA flags older than 12 months with read sites, and marks flags with no read site in the repo (plugin-read flags) as held.
- [ ] T11 Test Medic (a second Tirion session, tests only). Done: a flag whose tests switched the flag passes Court.
- [ ] T12 Court check 4 (leftovers via staticcheck) and the send-back loop, with a maximum of 2 retries. Done: an orphaned helper gets sent back and fixed in the log.
- [ ] T13 `crew.ts` and `run.ts`: crew, durable store and worker, budget, per-step time limits. Done: a kill at any step resumes correctly 3 times in a row.
- [ ] T14 Mattermost target (check C9): Postgres-only Docker, `go work init && go work use . ./public`, flag parsing from `SetDefaults`, held rule for web-app flags. Done: one Mattermost flag (start with `WebSocketFrameLimits` or `EnableMFIPluginSignaturePublicKey`) reaches a gated pull request.
- [ ] T15 Omega Memory lessons (skip if behind). Done: a lesson from flag 1 appears in flag 2’s prompt.
- [ ] T16 2-hour trial night from 11 PM, with one manual kill. Done: a log with real work and a clean resume.

**M4: Report, kit, official night (Dec 21)**

- [ ] T17 Fix trial issues. Done: the trial’s failures are listed in `docs/decisions.md` and fixed.
- [ ] T18 Night Editor: Markdown report plus the static dashboard, with every claim checked against the log. Done: the dashboard builds from the trial log.
- [ ] T19 Judge kit: Dockerfile plus `make plug-test`. Done: passes in a clean container.
- [ ] T20 Schedule the official run for 11 PM. Done: the run starts on its own.

**M5: Submit (Dec 22–23)**

- [ ] T21 Review the night, commit the log, publish the dashboard, write the README (with the tool list). Done: everything in the submission checklist except the video.
- [ ] T22 Video, social posts, feedback form, submit by Dec 23, 8 PM. Done: submission confirmation.

## Kickoff prompt for the build chat

Paste this as the first message in the new chat or Claude Project, with the link to this doc.

```
We're building Sundown for the WeMakeDevs Night Shift hackathon (deadline Dec 23, 11:59 PM IST). The full plan is in this doc: <link>. Read all of it first, especially Build handoff, Day-1 checks, Environment setup, Repo layout and Build tasks.

How we work:
- You drive Tirion through a shell in my WSL2 folder ~/nightshift. Tirion writes all of Sundown's code via `tirion --prompt`; you write the prompts, run commands, read results and steer. Log every Tirion prompt and reply in docs/tirion-log/.
- Work through tasks T1 to T22 in order. A task is done only when its done check passes. Commit after each.
- Do the Day-1 checks against the real docs before building. Where the doc is wrong, the real docs win; record it in docs/decisions.md.
- Ask me for: sign-ins and tokens, approving downloads and installs, every push to GitHub, any GitHub or SonarQube setting change, and a review at the end of each milestone.
- If T3 (Tirion headless resume inside an Omega worker) fails, stop and tell me; we switch ideas.

Start with T1.
```
