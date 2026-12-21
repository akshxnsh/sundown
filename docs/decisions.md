# Decisions log

## 2026-12-19 Day-1 checks (docs reading only, nothing installed yet)

### C1: Does `tirion --prompt` run headless with approvals off and print a session id? (answer from docs, not yet tested)
Source: https://www.tirioncode.com/docs/automation/
- `tirion --prompt "..."` (short `-p`) runs one prompt, no interactive session, exits when done.
- `--prompt-permission-mode fail-on-ask` refuses every would-be approval and exits 1 (nothing ever waits for a person).
- `--format result-json` prints one JSON object at the end with `final_text`, `outcome`, `session_id`, `usage` (cost). `--format jsonl` streams events.
- `--timeout <seconds>` caps a run (exit 143 on expiry). `--cd <dir>` sets the folder. `--access <level>` sets the Access level. `-o <file>` writes the final answer.
- Exit codes: 0 done, 1 stopped/failed, 2 malformed, 3 unknown name/session id, 75 provider connection lost (safe to rerun), 130/143 signal/timeout.
- Provider key in CI: env var named on the Provider profile in `$TIRION_HOME/config/user-settings.toml` (or `TIRION_SETTINGS_PATH`).
- Status: matches the plan. To confirm by running it in T2/T3.

### C2: Resume a session by id after the process is killed? (docs say yes, not yet tested)
- Sessions are saved on disk and run in Tirion's background service. A later run passes the session id to `--resume`. Unknown id gives exit 3.
- Sessions inactive for 30 days are deleted (not a problem for this hackathon).
- Status: to be proven by the T3 kill test.

### C7: Is "Vortex" a real Tirion mode?
- Yes. Vortex is Tirion's SonarQube Cloud / Server integration (docs: /docs/vortex/). Off until a workspace is connected to a SonarQube project. It checks coding guidelines before edits, dependencies for vulnerabilities, and runs agentic analysis after a task. Keep it in the pitch, described this way (not as a separate mode).

### Install facts (Tirion)
- Native Windows x86_64 build exists, so Tirion can run on Windows or in WSL. Installer (official): Windows `install.ps1`, Linux `install.sh` at https://github.com/tirioncode/tirion. Options `--no-app` / `-NoApp` install the terminal app only; `--dry-run` shows what it would do. Check with `tirion doctor`.
- NOT installed yet: waiting for Akshansh's approval.

### Environment findings (T1 start)
- Windows: Node 22.15.0 (plan wants 22.18+), Git 2.50.1, gh 2.103.3, Docker 29.9.2, ffmpeg present. Missing: Go, Tirion, asciinema.
- WSL Ubuntu 26.04: git only; missing Node, Go, gh, staticcheck, asciinema, agg, ffmpeg.
- Project folder is `C:\Coding Shuttle\Sundown` (Akshansh's instruction), not `~/nightshift` as in the plan.

## T1 result (2026-12-19)
- Installed on Windows (approved by Akshansh): Tirion 0.5.0.983 (terminal app, official installer), Go 1.27.5, Node 22.24.0 (upgrade from 22.15), staticcheck 2026.2.2 (go install). Docker Desktop started; `docker ps` works.
- Done check: `node -v` v22.24.0, `go version` go1.27.5, `tirion --version` 0.5.0.983, `docker ps` OK. Run from Windows PowerShell, not WSL (project lives in C:\Coding Shuttle\Sundown).
- Not yet installed: asciinema and agg (Linux tools, needed only for terminal clips; install in WSL later when first clip is recorded, with approval). ffmpeg is already on Windows.
- Tirion provider sign-in pending (handled by Akshansh in a separate thread). `tirion doctor`: provider not configured.
- winget needed a `winget source update` before the Node upgrade would download.

## T2 reading: Omega (C3, C4), from the Omega README and cookbook on GitHub (future-agi/omega, main) 2026-12-19

### C3: API names today
- Node >= 22.18 required (we have 22.24). Packages exist as named in the plan: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`. The README warns: never install `@omega/*` (unrelated third party). Some docs pages still import `@omega/core`; use `@future-agi/omega-core`.
- Durable runs match the plan: `new DurableRunController({ runtime: app.runtime, store: new FileDurableRunStore(path) })`, `controller.submit(agentDef, { input })` persists a goal without blocking, `new DurableRunWorker({ controller, workerId }).run()` drains queued goals and recovers if a worker restarts mid-run. `app = createOmega({ providers: [createProviderFromModel("openai:...")] })`.
- Crew: `defineCrew({...})`, `crew.kickoff({ ...inputs })`, task `context` links tasks (exact field names to check when coding T13).
- OS: Omega runs on macOS and Linux; Windows support is partial (CI runs only subagent tests there). DECISION NEEDED: run Omega and the build in WSL Ubuntu, as the plan says, not natively on Windows. Ubuntu 26.04 also restricts unprivileged user namespaces, which Omega's chat shell sandbox may need.

### C4: Recipe 52 (Supervise CLI subagents)
- Recipe 52 is about wrapping any stdin-to-stdout CLI as a worker: `createShellSubagentProfile({ id, command, args, env, timeoutMs })` (task goes to stdin), `SubagentSupervisor` + `FileSubagentSessionStore` (start, wait, cancel, replay), `LocalSandbox({ mode: "local", root, inheritEnv: false })` keeps keys away from the CLI. Crash recovery is by `omega agent-mailbox` + `omega workers recovery-plan` / `apply-recovery`.
- Note: `tirion --prompt` takes the task as an argument or piped stdin, so it fits this profile. `inheritEnv: false` hides provider keys from Tirion, so the profile's `env` must pass whatever Tirion needs (or Tirion uses its own saved sign-in).
- Recipe 39 (checkpointed workflow) shows a SIGKILL then resume with no repeated side effects: the model for T3.

## T2 live tests (2026-12-19, Windows Tirion 0.5.0.983, claude_code / claude-sonnet-5-5)

### C1 CONFIRMED
`tirion --prompt "..." --prompt-permission-mode fail-on-ask --format result-json --timeout 180` edited a file headlessly, exited 0, printed JSON with `session_id`, `outcome.status: completed`, `final_text`, `usage`. `--format jsonl` prints `session_id` in the first event (`stream_header`), so Sundown can save the session id before the work ends. No approval prompts.

### C2 CONFIRMED (with a caveat)
Started a six-file task headless, hard-killed the process (Stop-Process -Force) after two files, then ran `tirion --resume <session_id> --prompt "..."`. The same session id continued, kept the first two files and created the remaining four (f3..f6). Caveat: the resumed run exited with code 1 and empty `final_text` although the work finished; Surgeon must verify the result by the diff and tests, not by Tirion's exit code. Tirion's background service also stays alive after the kill (sessions run in a background service), which is what makes resume work.

### C8/C9 (from the parallel research thread)
Saved in docs/decisions-C8-C9.md. Key points: Gitaly has only 4 on-by-default flags; suggested T7 flag is `ref_iterator`. Mattermost candidates: CJKSearch for the demo, NotificationMonitoring for a dry run.

### WSL toolchain installed (approved 2026-12-19, no sudo, user-space)
Node 22.24.0 (nvm), Go 1.27.5 (~/.local/go), gh 2.108.0, staticcheck 2026.2.2, asciinema 3.2.1, agg 1.9.0, Tirion 0.5.0.983. WSL Tirion has no provider sign-in yet.

### C12 ANSWERED (from the official hackathon page FAQ, no Discord ask needed)
Source: https://www.wemakedevs.org/hackathons/nightshift. FAQ: "A personal repo, a fork of an open-source project or a sample project is fine." The submission must be "A public GitHub repo with your project, started during the hackathon." Rule 2: code, agents and SonarQube project must be created during the hackathon. So: a new Sundown repo plus pre-existing Gitaly/Mattermost forks (or imports) as targets is allowed. Never send anything upstream.

## T3 PASSED (2026-12-19, Windows native, Node 22.24, Omega core 1.5.0, Tirion 0.5.0.983)
Spike in `spike/` (written by Tirion; prompts and replies in docs/tirion-log/): an Omega checkpointed workflow (`defineWorkflow` + `AgentWorkflowRunner`, file run store under spike/.run) with steps prepare, tirion_edit, finish. `node plug-test.mjs` starts the run, waits until Tirion has made part2.txt (half done), hard-kills the whole process tree (taskkill /T /F), then runs `node run.mjs resume`.
Result (PASS): `prepare` ran once and was skipped on resume ("skip prepare (already done)"); `tirion_edit` has 1 start + 1 resume event with the SAME Tirion session id (`tirion --resume <id>` continued the half-done edit); part1..part6 exist and target.txt is alpha then beta; `finish` ran once.
Findings:
- Omega prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: a tool step in flight when the process dies re-runs on resume (no durable tool journal). Our step is written to be safe to run twice (it resumes the saved Tirion session). A durable tool journal (`workflowRunStoreToolJournal`) can be added later.
- Omega works natively on Windows for this use (partial-support note in its README did not bite). WSL stays available, with WSL Tirion still unsigned-in.
- RELIABILITY RISK: Tirion on the `claude_code` provider (Claude Code Pro plan) failed several times mid-task with "provider stream failed: Claude Code stopped before it answered; gave up after 5 reconnect attempts" on longer prompts (about 1 minute in), and the failed run exits 1 with empty final text. Short runs are fine. For the official night run use a real API-key provider (set in `.env`) and make every step retry once with `--resume`; Court/Surgeon must verify by diff and tests, never by Tirion's exit code.
- Wrapper `scripts/tirion-run.ps1` logs every prompt and reply; it passes the prompt with `--prompt @file` because PowerShell 5.1 mangles quotes in long inline prompts (exit 2).

## Decision (Akshansh, 2026-12-19): Tirion stays on the Claude Pro plan, no API key
Do not rely on an API-key provider. Design around the `claude_code` provider's stream drops: keep every Tirion step short and single-purpose, retry a failed or empty-output run once or twice with `tirion --resume <session_id>` (small "continue" prompt), and verify results by diff and tests, never by Tirion's exit code or final text. Per-step time limits still apply; a step that keeps failing becomes "held". Watch the plan's usage limit during the 6-hour night (cost per flag shows in the report). Revisit only if the Dec 20 trial night shows too many drops.

## Submission checklist additions (from the official hackathon page, relayed 2026-12-19)
Add to PLAN.md's submission checklist:
1. The repo needs an open-source LICENSE file (add one at T4 scaffold; Apache-2.0 unless Akshansh prefers MIT).
2. The 6-hour run log lives in a `runs/` folder in the repo, timestamped (already `runs/<date>/log.jsonl`).
3. Install Omega only from npm and only the `@future-agi/*` scope; never the `@omega/*` scope (done).
4. README must also cover setup steps and `.env.example` must ship (names only, no values).
5. The event's SonarQube quality gate cannot be changed or weakened (matches our rule).
6. Social posts (X and LinkedIn) must say it is for Night Shift and tag Sonar (@SonarSource), Future AGI (@FutureAGI_), WeMakeDevs (@WeMakeDevs).
Judging weights: Tirion + SonarQube 25 (issues found and fixed), Omega 25 (clear roles and handoffs, no repeat work after restart, readable long log), both tools together 20 (tie-breaker), real-team trust 20, video 10. So "SonarQube issues found and fixed" must be visible in logs, the PRs, the Morning Report and the video.

## T5 targets (2026-12-19, approved by Akshansh)
- `sundown-gitaly`: https://github.com/akshxnsh/sundown-gitaly, a plain import (not a fork) of GitLab's Gitaly master at af975d20fec43956eddd46dc3926508c5b30e261 as one orphan commit (the shallow clone could not be pushed with history). Local clone: `C:\Coding Shuttle\Sundown-targets\gitaly`, origin points only at sundown-gitaly.
- GitHub push protection blocked the first push because Gitaly's `internal/backup/sink_test.go` contains a dummy Google service-account JSON. The scanner was not bypassed; the placeholder ids and email were redacted in our copy of that test file.
- `sundown-mattermost`: https://github.com/akshxnsh/sundown-mattermost, fork of mattermost/mattermost (not cloned yet). All PRs target these repos' own main; `createGithub` has an allowlist that refuses anything else.
- Gitaly needs Go 1.26.0 (go.mod); we have 1.27.5.
- Flag for T7: `ref_iterator` (internal/featureflag/ff_ref_iterator.go, on by default since v18.3.0, issue https://gitlab.com/gitlab-org/gitaly/-/issues/6839). One production use: internal/gitaly/service/ref/find_local_branches.go:87; one test registration: find_local_branches_test.go:24.
- C10 (SonarQube Cloud API for a PR's quality gate): implemented in src/tools/sonar.ts from the documented endpoints `/api/qualitygates/project_status?projectKey=&pullRequest=` and `/api/issues/search?...&pullRequest=`; to be verified live in T9.

## T4 SonarQube Cloud (2026-12-19, set up by Akshansh)
- Organization key: `akshxnsh` (GitHub-bound, Free plan). Projects (all public): `akshxnsh_sundown`, `akshxnsh_sundown-gitaly`, `akshxnsh_sundown-mattermost`. A second manual org named "sundown" exists and is unused.
- Public projects answer `api/qualitygates/project_status` and `api/components/show` without a token, so Court can read PR gates unauthenticated; a SONAR_TOKEN is only needed for private data. Never loosen the default gate.

## Target switch and stack-agnostic design (2026-12-19)
- **Targets are now Grafana (Go backend + TypeScript frontend) and Mattermost.** Gitaly is dropped (only 4 on-by-default flags, needs a Linux-only bundled Git; I could build it in Docker and run Surgeon on `ref_iterator`, which proved the loop, but Grafana has 62 on-by-default flags, 27 older than a year). Memo: project file `sundown/target-repos.md`. Fork: `akshxnsh/sundown-grafana`; SonarQube project `akshxnsh_sundown-grafana` (org `akshxnsh`, Automatic analysis, default gate). First flags: Go `rememberUserOrgForSso` (pkg/services/authn/authnimpl/sync/user_sync.go:835), TS `otelLogsFormatting`. `sundown-gitaly` stays in place, unused.
- **Stack-agnostic core.** Surgeon, Court and Test Medic hold no language rules; everything language-specific is behind `TargetAdapter` (`src/targets/adapter.ts`): test-file and generated-file rules, build/test/dead-code/regenerate commands, test result parsing, flag-forcing hint, optional container image. Adapters: Go and TypeScript. Per-target config lives in `sundown.targets.yml` (flag discovery globs, how "on by default" is detected, age source, container, regenerate command, generated paths), loaded by a small hand-written parser (no new dependencies). Court boundary rule 2: generated files (e.g. Grafana's feature toggle files) may only change through the regenerate command (`make gen-feature-toggles`), never by hand.
- **Gitaly-in-Docker findings kept for the record:** native Windows `go build ./...` fails because Gitaly embeds `_build/bin/*` binaries; fix was `golang:1.27` in Docker plus `make build-bundled-git-{master,prev,mvcc}` after installing meson, ninja, cmake and libcurl/openssl/pcre2/expat dev packages. Docker image `golang:1.27` (1.34 GB) was pulled. First real Surgeon run removed `ref_iterator` (3 files, 61 lines removed, 2 added); build passed; tests then needed Test Medic (a test referenced the removed flag), which is exactly the Surgeon/Test Medic split in the plan.
- **Review fixes applied (Tirion):** F1 redaction keeps SonarQube issue keys, F2 push guard, F3 baseline tests must really run, F4 fresh-gate wait and infra-held verdicts, F5 pending checks, F6 Surgeon commit hygiene, F11 paged issues; SonarQube S1 (critical), S2 (validation), S3 (minor). Still open from the review: F7/F8 (Tirion retry and tree-kill), F9 (Surgeon branch handling), F10 (Court check 4, leftovers), F12 (push/PR in oneflag).
- **Recording note:** the first asciinema attempt (headless, WSL calling Windows PowerShell) produced an empty cast; terminal clips will be recorded from a real terminal session instead.

## Open: SonarQube gate on sundown main is still ERROR (2026-12-19)
- After S1/S2/S3, 15 issues remain (new_security_rating 3): tssecurity:S8707/S8705 taint flows from the CLI args in oneflag.ts (our validate.ts helpers are not recognised as sanitizers), 3 regex S8786 findings, S4036 PATH in court.ts and two spike files. Flows are saved in prompts/sonar-flows.txt; prompts/s4.txt is the next Tirion step (fix at the CLI chokepoint). The first S4 attempt was cut off by Tirion stream drops and left a half edit that broke 6 tests, so it was reverted; the Tirion logs are kept.

## Hand edits (Claude Code, tiny fixes)
- 2026-12-19: `src/targets/config.test.ts` line 25, expected generatedPaths count 4 to 5 after adding `packages/grafana-data/src/types/featureToggles.gen.ts` (config change; Surgeon's first Grafana run showed `make gen-feature-toggles` also rewrites that file).
- 2026-12-19: `sundown.targets.yml` generatedPaths for both Grafana targets, same reason.

## Pacing and limits (requirements from Akshansh, for T13)
- The official run must not stall on the Pro usage limit: cap Tirion calls per hour, cooldown between flags, and on a limit or stream error hold the flag, back off and retry (waits of up to an hour or more, each logged as a "limit pause" and shown in the Morning Report) rather than fail or spin. Akshansh will time the run so the limit resets once mid-run. Measure one full flag's cost (wall time, Tirion calls) and log it.
- 2026-12-19: `src/agents/surgeon.ts:43` added `maxBuffer: 256 MiB` to the git helper (Grafana run failed with ENOBUFS because Tirion's tests left a Go cache directory in the repo; also excluded `.gocache-tmp/` via the target clone's .git/info/exclude).
- 2026-12-19: src/targets/config.test.ts line 22 container image name updated to sundown-go-target:1.27 (docker/go-target.Dockerfile adds staticcheck to golang:1.27 for the leftovers check).

## First trial run findings (2026-12-19, run trial-night-01, killed by me after flag 1)
- Real-world bugs found by running on Grafana, all fixed through Tirion: Scout registry parser matched 0 of 62 entries; one dotted flag name crashed the whole Scout run (now held); Go baseline run lacked `-v` so no test counted as passing; baseline entries were bare test names while Court expected `unit:Test`. Flag 1 was held by the Court loop after 2 send-backs ("step court over 1200s"), which is the designed hold behaviour, but I stopped the run to save Tirion usage and fixed the bugs first. Local branches from this run were deleted; nothing was pushed.
- SonarQube: `akshxnsh_sundown-grafana` has no analysis at all (see docs/for-the-morning.md), so PRs there end "held: SonarQube result unavailable".

## Hand edit: generatedPaths for Grafana (2026-12-19)
Config only: added the openfeature `.gen.ts`/`.gen.d.ts` files and the feature-toggles docs index to `generatedPaths` of both Grafana targets (they are rewritten by `make gen-feature-toggles`), and bumped the count in `src/targets/config.test.ts` from 5 to 8. Without this the read-site rule saw generated files as read sites.

## Trial nights 3-10 (2026-12-19), what the real runs found (all fixed through Tirion)
Scout registry parser; odd flag names; Go verbose baseline; baseline `unit:name`; Court step limit and Sonar wait; read-site rule honours generatedPaths; push/PR reuse on re-runs; Surgeon stale-branch reset (fresh start only); Sonar project key per target; send-back retry resets to the Surgeon commit and re-runs Test Medic. Trial night 10: first `ready` verdict, PR https://github.com/akshxnsh/sundown-grafana/pull/4 (renderAuthJWT), gate OK, no send-backs, 2 Tirion calls.

## Cost of a real flag (trial night 12, Grafana Go target, 2026-12-19)
3 flags in 1h 44m wall time (15:05 to 16:49 UTC, Scout included) and 8 Tirion calls in total: 1 flag ready (onlyStoreActionSets, about 34 min, 2 Tirion calls, no send-backs), 1 held (inlineLogDetailsNoScrolls, Court hit an infra failure while the PC was offline), 1 held (useSessionStorageForRedirection, Go+TS, behaviour check still failing after 2 send-backs). Roughly 4 Tirion calls and 35 minutes per easy flag including retries; no usage-limit pause occurred.

## Court runs local checks while waiting for Sonar (2026-12-19, approved by Akshansh)
- **Why:** Court used to push only after every local check passed, so the 3 to 4 minute Sonar wait was stacked on top of the checks. Now Court pushes right after Surgeon/Test Medic and polls Sonar for that head sha while build, tests, leftovers and flag-gone run.
- **Rules:** wait for both, then send back once with both failures (a retry costs about 15 minutes, much more than the wait). Exception: a real build failure sends back immediately, since tests cannot run. Sonar result must match the PR's current head sha; Test Medic's re-push starts a new wait. Sonar timeout or error is held with the reason and sha logged. Docker/network errors keep retry-then-hold. New log events: `court_timing`, `sonar_timeout`, `sonar_skipped`.
- **Trade-off and fix (Akshansh):** the early PR is opened as a DRAFT. A `ready` verdict marks it ready for review; a `held` verdict labels it `sundown-held`, comments the reason and closes it, so the forks only show finished PRs as open (closed PRs do not block Scout next night). If the close call fails the draft stays open and is logged as `pr_report_warning`. Flags where Test Medic has to run overlap less, because its re-push invalidates the early Sonar run.
- **Measured from real runs (runs/ logs):** Sonar waits were 186 to 253 s when it reported. Flags without Test Medic (trial-mm-02, trial-night-13) would have saved about 209 s and 228 s. With Test Medic, only the leftovers/flag-gone part after Medic overlaps.


## Trial night 13 (2026-12-19)
2 flags, 4 Tirion calls, 31 minutes: `inlineLogDetailsNoScrolls` ready (Grafana PR 7, gate OK, no send-backs); `useSessionStorageForRedirection` (Go + TS, login flow) correctly held after the behaviour check kept failing (TestOAuthLogin_Redirect). Held reasons now appear in the log. Totals so far: 3 ready PRs on real forks (Grafana 4, 6, 7) plus Mattermost 1, all with the SonarQube gate OK and none merged.

## 2026-12-20 Merge main into PR 13 (court.ts)
Conflict in `checkBehaviour` between PR 12 (failure messages, headTailLines) and PR 13 (timedOut flag). Kept both sides unchanged; no new logic.

## 2026-12-20 Merge main into PR 11 (run.ts, config.ts)
Conflicts in imports, `realDeps` signature/call and `TARGET_KEYS`. Kept both sides (preflight imports + PR config; `courtParallel` + `pr` keys). No new logic.

## 2026-12-20: Organic 6-hour fill instead of padding or rescans
The night fills its hours with real work: an ordered repo list plus an end time (`sundown.night.yml`). Scout scans one repo, the crew clears its safe flags, then the next repo. A rescan pass was dropped as ambiguous; more repos on the list is the lever. The night never waits to pad time and never starts a flag whose estimate would pass the end time; the Morning Report states why it ended. Built by Tirion (docs/tirion-log, prompt prompts/night/organic-fill.txt).

## 2026-12-21 Hand edit: Scout holds flags with unknown age
Hand edit made with Claude Code (not Tirion), approved by Akshansh. `decideFlag` in `src/scout/decide.ts` only held a flag when `ageDays` was set and below the minimum, so a flag with no age (for example Mattermost flags, which have no age source) skipped the check and could be removed. Added a rule before the "too new" check: `ageDays === undefined` now holds with "age unknown: no age source for this flag, so it can't be proven old enough". Added a unit test in `src/scout/decide.test.ts` (no `ageDays`, usable baseline, no issue text gives hold, source rule). Nothing else in `decideFlag`, `discover.ts`, the adapters or `sundown.night.yml` changed. `npm test`: 435 pass, 0 fail.

## 2026-12-21 Omega v2, Phase 0: switches recorded per run
Rollback tag `pre-omega-v2-2026-12-21` (b8c06ed) pushed first. New `sundown.omega.json` (tirionWorker, runStore, courtGraph, scoutGraph, all false) loaded by `src/crew/omegaConfig.ts`; `SUNDOWN_OMEGA_OFF=1` forces everything off. `startRun` and `startNight` write the switches into `meta.json`; every resume reads them back from there and never reloads the file, so a run keeps the shape it started with. Code written by Tirion (docs/tirion-log/20261221-163821-omega-p0-switches.md); plan, prompt and review by Claude Code (written with Claude Code). Baseline on main: 502 tests pass, plug test PASS, night tests 11/11; after: 510 pass in both modes, plug PASS, night 11/11.
## 2026-12-21: Phase 6, live view (`node src/cli/watch.ts`)
A read-only local page at http://127.0.0.1:4400 that shows the run live: a pure reducer over the run log (`src/watch/state.ts`), a small HTTP server on 127.0.0.1 only (`src/cli/watch.ts`), and one page (`src/watch/page.html`, rows built with textContent, links only for GitHub PR URLs). It is a separate process that writes nothing; it also reads Omega's run store, the flag checkpoint and `live-tirion.json` when they exist (they come with later phases) and copes when they don't. All source written by Tirion (prompts and replies in docs/tirion-log, P6a/P6b); gate: npm test 516/516 with and without SUNDOWN_OMEGA_OFF=1, plug test PASS with the page open (kill and resume show as a restart), night tests 11/11. No new dependencies.
## 2026-12-21 Phase 5.1: held PR wording
A held or still-open PR no longer claims "Tests passing with the flag on, before and after". buildPrBody takes an outcome (ready, held, pending) and picks the heading. Built by Tirion (docs/tirion-log, prompt prompts/omega-p5/p5-1-held-pr-wording.txt); planned and checked with Claude Code. The plan expected one old heading assertion to update; none existed, so no existing test was edited.

## 2026-12-21 Phase 5.4: preflight checks
Preflight now checks gh sign-in, that each container target's database container is running, at least 20 GiB free on each local directory's drive, and that runs/ is writable. Built by Tirion (docs/tirion-log, prompt prompts/omega-p5/p5-4-preflight.txt); planned and checked with Claude Code.

## 2026-12-21 Phase 5.2: heartbeat
A heartbeat event (phase, flag, elapsed seconds) is written every 10 minutes during a run, so a quiet stretch such as a limit wait still shows signs of life. Built by Tirion (docs/tirion-log, prompt prompts/omega-p5/p5-2-heartbeat.txt); planned and checked with Claude Code.

## 2026-12-21 Phase 5.3: minimum run length
New night key minHours (0.5 to 12). If the repos run out before that, the night waits and logs night_fill_wait with the target time, with heartbeat phase waiting_for_min_length, then ends as before; a resume keeps the original clock from the run_start event. No rescanning to fill time. sundown.night.yml sets minHours: 6.25. One existing config test compared the real sundown.night.yml and had to gain minHours: 6.25 in its expected value; that is the only existing test touched in Phase 5 (apart from none for 5.1). Built by Tirion (docs/tirion-log, prompt prompts/omega-p5/p5-3-min-hours.txt); planned and checked with Claude Code.

## 2026-12-21 Omega v2, Phase 1: Tirion as an Omega-supervised worker
Every Tirion call (Surgeon, Test Medic, Scout's ask) now runs through Omega's `SubagentSupervisor` (Cookbook 52) when `tirionWorker` is on: `src/crew/omegaWorkers.ts` builds one trimmed session store per flag (`omega/sessions/<flag>.json`, output capped at 64 KiB) with the role, node and run id as the parent, and writes a live text tail to `omega/live-tirion.json`. `src/tools/tirion.ts` keeps today's spawn as `runOnceDirect` and shares one JSONL parser between the two paths; `runTirion` (retry, limit detection, logging) is unchanged. `src/crew/omega.ts` sets the role/flag context per step. The plug test now copies the repo's `sundown.omega.json` into its work folder so it really runs with the switches on, and checks that a session file was stored. Switch `tirionWorker` turned on. Code by Tirion (docs/tirion-log/*omega-p1*); plan, prompts and review by Claude Code (written with Claude Code).

## 2026-12-21 Omega v2, Phase 2: run store, trace file, Omega-sourced handoffs
With `runStore` on, each flag run is saved to Omega's `FileWorkflowRunStore` (`runs/crew/<id>/omega/workflow-runs.json`, readable with `npx @future-agi/omega workflow list --run-store ...`), a `FileTraceSink` writes `omega/traces.json`, and the `handoff` log lines are read from Omega's own `workflow.checkpointed` edge ids (`source: "omega"`) instead of Sundown's logger. With the switch off nothing is written and `handoffLog` is used as before. Stores are written unencrypted (`OMEGA_STORE_ENCRYPTION=off`) so judges can list them. Change made while testing: `startRun` and `startNight` no longer read `sundown.omega.json` themselves (an undefined `env.omega` means all off, as the plan says); only the CLI entry loads the file, so old tests never see the repo's switches. Note: a hard kill saves no record for the killed process (it dies before the save), so the plug test's run store lists one record (the resumed run, `resumed: true`), not two; a run stopped by its abort signal does save. Code by Tirion (docs/tirion-log/*omega-p2*); plan, prompts and review by Claude Code (written with Claude Code). Switch `runStore` turned on.

## 2026-12-21 Omega v2, Phase 3: Court's loop and Test Medic as Omega steps
With `courtGraph` on, each flag is an Omega graph `scout -> surgeon -> courtCheck -> testMedic -> courtVerdict -> report`. Court sending a flag back is a labelled loop edge `courtVerdict -> surgeon` (at most 3 passes, with a fallback edge to report when passes run out), so a kill during pass 2 resumes pass 2 without rerunning pass 1. `courtVerdict` reads the PR's SonarQube gate and open issue keys and routes the flag back to Surgeon with them; the PR stays a draft and nothing is merged. The hidden 45-minute court step and `court.json` are gone on this path. Court's helpers (infra-retry Sonar wait, send-back, infra hold) were extracted from `courtLoop.ts` and are shared by both paths (no copied blocks). New: `src/agents/courtSteps.ts`, graph support in `src/crew/omega.ts`, `flagGraph()` and a Scout re-check step in `src/crew/steps.ts`, `retrySurgeon`/`scoutRecheck`/`court.make` in `run.ts` (one shared `courtClosures`). Accepted trade-off: the split runs the leftovers check after the behaviour check instead of overlapping them, costing a few minutes per flag. The plug test's court check now accepts the graph's `courtVerdict` step. Code by Tirion (docs/tirion-log/*omega-p3*); plan, prompts and review by Claude Code (written with Claude Code). Switch `courtGraph` turned on.

## 2026-12-21 Omega v2, Phase 4: Scout's scan as an Omega workflow
With `scoutGraph` on, Scout's scan of a repo is an Omega workflow with one checkpointed step per candidate flag (`examine-000`, ...). `runScout` was split into `prepareScout` (discover, rank, open-PR lookup) and `examineCandidate` (one candidate's baseline and decision, writes `queue_entry`); `runScout` calls both unchanged. The ranked list is saved once to `<crewDir>/scout/<repo>/candidates.json` and a resume loads it instead of discovering again, so a base branch that moves between a kill and the resume cannot change which flag a finished step stands for. After a kill, a resume continues at the next candidate; the limit and stop rules are honoured per step; a scan that did not finish throws instead of returning a partial queue. Scans also land in the Omega run store. Switch `scoutGraph` turned on; `SUNDOWN_OMEGA_OFF=1` restores `runScout`. Code by Tirion (docs/tirion-log/*omega-p4*); plan, prompts and review by Claude Code (written with Claude Code). Still to do in Phase 8: the Scout kill point (`examine-001`) and the real-flag run D.

## 2026-12-21 Omega v2, Phase 8.1: plug test at every kill point
`node scripts/plug-test.mjs --kill-at <point>` holds the fake run inside the chosen step (`SUNDOWN_FAKE_HOLD`, helper in `src/cli/fakeHold.ts`), hard-kills the process tree once the log shows that step's `step_start`, resumes, and checks that no finished step starts again, the outcome equals an unkilled run's (ready 1, failed 0), and the Omega run store has a `resumed: true` record. Points: `examine-001` (Scout's scan runs the real `runScoutAsWorkflow` in the fake env when `scoutGraph` is on), `scout`, `surgeon`, `courtCheck`, `testMedic`, `courtVerdict`, `surgeon@2` (`SUNDOWN_FAKE_SENDBACK=1` makes the fake Court send back once), `report`. `npm run plug-all` runs them all. Results with every switch on: all 8 PASS. With `SUNDOWN_OMEGA_OFF=1`: the default kill point PASSes and the graph-only points are skipped. `npm test` 584/584 both modes, night tests 11/11. Code by Tirion (docs/tirion-log/*omega-p8*); plan, prompt and review by Claude Code (written with Claude Code).

## 2026-12-21 Omega v2, Phase 7: docs
README and night runbook now describe the Omega graph per flag, supervised Tirion workers, the run store, Scout's resumable scan, the switches in `sundown.omega.json` with the `SUNDOWN_OMEGA_OFF=1` fallback, and the live page. Docs only, no `src/` change. Written with Claude Code.

## 2026-12-21 Omega v2, Phase 8: preflight fails on a shallow clone
A shallow Mattermost clone (52 commits) made Scout's git-history flag age unknown, so every flag was held ("age unknown: no age source"). Found in the first real Mattermost run; fixed by `git fetch --unshallow` (now 24,530 commits). Preflight now has a `shallow[<target>]` check that fails when `git rev-parse --is-shallow-repository` prints `true`, with the fix in its detail, so it cannot happen silently on the official night. A missing clone or an unclear answer adds no result (the clone check already reports a missing clone). Code by Tirion (docs/tirion-log/*omega-p8b*); plan, prompt and review by Claude Code (written with Claude Code).

## 2026-12-21 Omega v2, Phase 8 results (on the real machine, all four switches on)
- **8.1 plug test at every kill point:** `npm run plug-all`, all 8 PASS (examine-001, scout, surgeon, courtCheck, testMedic, courtVerdict, surgeon@2, report); `node scripts/plug-test.mjs` PASS with `SUNDOWN_OMEGA_OFF=1`. `npm test` 587/587 and night tests 11/11 in both modes.
- **8.3 D, kill during Scout's scan (Grafana, run `omega-real-d`):** killed after 3 `queue_entry` events, resumed with the same run id: 46 candidates examined, 0 repeated `queue_entry`, run_summary written. A plain Grafana scan (`omega-real-b`) held all 46 candidates (open PRs from earlier nights, unsupported names, too large), so Grafana has no flag left for the crew right now.
- **8.3 B/C/E, Mattermost (run `omega-real-c3`, `--flags 1`):** Scout's scan (workflow, 29 steps) queued `NotificationMonitoring`; the flag ran through the graph scout, surgeon, courtCheck, testMedic, courtVerdict, then Court sent it back (`flagGone`: `e2e-tests/playwright/lib/src/server/default_feature_flags.ts:39` still referenced it), Surgeon ran pass 2, Court said ready, report ran. This is a real send-back through the loop edge (run E). SonarQube gate OK on both passes, PR https://github.com/akshxnsh/sundown-mattermost/pull/2 opened, nothing merged, 2 Tirion calls, no `court.json`, session file `omega/sessions/NotificationMonitoring.json`, `npx @future-agi/omega workflow list` lists the scan and the flag run. PR heading is "before and after" because Court said ready.
- **Not run:** plan run A (Grafana with `courtGraph` off), since Grafana had no eligible flag and everything is merged with the switches on; the fallback path is covered by the plug test and `npm test` with `SUNDOWN_OMEGA_OFF=1`. The 2 to 3 hour rehearsal night (8.4) and the live-page check on Edge or Chrome are not done.
- **Problems found and fixed:** (1) The plug test ran from a temp folder and never saw `sundown.omega.json`, so it always ran with the switches off (fixed in Phase 1). (2) `startRun` and `startNight` read the repo's switches file, which changed what old tests saw (fixed in Phase 2). (3) The Mattermost clone was shallow (52 commits), so every flag had "age unknown" and was held; fixed with `git fetch --unshallow`, and preflight now fails on a shallow clone (PR 36). (4) Right after unshallowing, git's auto-gc made the age lookup time out and the ages were unknown again; waiting for the gc to finish fixed it. Worth running `git gc` once before the official night.
- **Run command note:** `node src/cli/run.ts start` run from the Sundown folder needs `--targets-file Sundown/sundown.targets.yml` (or `SUNDOWN_WORKSPACE_ROOT`) because the default workspace root is the parent folder.
Written with Claude Code; the code in the Phase 8 PRs is Tirion's.

## 2026-12-21 Omega v2, Phase 8: a Court send-back that ends ready is not an issue
The Morning Report called a night "Completed with issues" whenever Court had sent a flag back, even when the flag ended ready (seen on the Mattermost test, `omega-real-c3`). `statusOf` now counts only held or failed flags and recovered interruptions as issues; a send-back is still counted in the run totals. Owner's call. Code by Tirion (docs/tirion-log/*omega-p8e*, run with the second Tirion home); plan, prompt and review by Claude Code (written with Claude Code). `npm test` 589/589 in both modes, night tests 11/11.

## 2026-12-22 Omega v2, Phase 8: the supervisor publishes and archives the night by itself
`scripts/night.mjs` now, after a normal finish only (not a stop, a give-up, or a `night_end` of error or stopped), (1) runs `src/cli/publish.ts` for the run log (report to Pages, Slack post; `SLACK_WEBHOOK_URL` is read from the Windows User variables if the process doesn't have it, never printed) and (2) archives the run log, supervisor log, `night.json` and the report pages into `runs/official-<date>/` on the branch `official/<run-id>`, pushed from a temporary worktree of origin/main (`scripts/archiveNight.mjs`), never to main and never touching the working tree. Both steps are logged as `supervisor_publish` and `supervisor_archive`, have time limits, and can never fail or hang the night. Opt out with `--no-publish` and `--no-archive`. Why: `.gitignore` keeps `runs/*` local except `runs/official-*/`, and the hackathon wants the official log in the repo. After the night the user opens a PR from `official/<run-id>`. Code by Tirion on the second home (docs/tirion-log/*omega-p8f*, *omega-p8g*); plan, prompts and review by Claude Code (written with Claude Code).

## 2026-12-22 Scout reads a flag card, so a new repo needs no new finder
Scout had two hard-coded finders (Grafana `registry.go`, Mattermost `SetDefaults`). A target's `flagDiscovery` can now carry a flag card: `globs`, `entryPattern` (named groups `name`, optional `stage`), `stageOk` and `forceOnHint`. A flag registered in several files is one flag, and it is skipped if any registration has a stage that is not allowed. `node src/cli/learn.ts --target <name>` has Tirion propose the card once; code checks it (compiles, files exist, usable names, at least half of the names used elsewhere in the repo) and it is saved only after a person types `y` in a terminal. It never runs during a night. Grafana and Mattermost keep their finders, and their discovery output was identical before and after. Tried on a separate cert-manager clone: 12 on-by-default flags found, 5 of them GA. Also fixed: a long Tirion reply was cut to its tail when bookkeeping events arrived in the middle of it. Limits: flags kept in a database or online service are not found, and the card's pattern only sees on-by-default registrations, so a flag that is on in one component and off in another would not be noticed (cert-manager has none today). Code by Tirion on the second home (docs/tirion-log/*flagcard*); card format, prompts and review by Claude Code (written with Claude Code).
