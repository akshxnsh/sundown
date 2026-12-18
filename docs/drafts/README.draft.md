# Sundown: stale feature flag removal, overnight

> DRAFT for the final README.md. Items marked **TODO** need real numbers or facts from the official night run. Copy this over `README.md` at T21 and delete this note.

Sundown removes **stale feature flags** from real Go and TypeScript code overnight and opens one pull request per flag for a person to review in the morning. It never merges, never sends anything upstream, and GitHub keeps each pull request locked until the SonarQube Cloud quality gate passes.

Built for the WeMakeDevs **Night Shift** hackathon with Tirion (Sonar), Omega (Future AGI) and SonarQube Cloud.

## Why this chore

A feature flag is an on/off switch around new code. Once a flag has been on for everyone, the switch and the old "off" path are dead code, and nobody goes back to delete them. Every release adds more. Uber's Piranha removed [around two thousand stale flags](https://www.uber.com/blog/piranha/), and [Sonar's own blog](https://www.sonarsource.com/blog/more-feature-flags-less-tech-debt/) describes the same cleanup as a source of tech debt (Sonar acquired Gitar, whose first product automated it).

Sundown targets two real codebases, as forks only:

| Target | Languages | Role |
| --- | --- | --- |
| [`sundown-grafana`](https://github.com/akshxnsh/sundown-grafana) (fork of Grafana) | Go backend, TypeScript frontend | Primary target. 62 flags are on by default in the registry and 27 of those are over a year old (TODO: recheck on the fork's date). |
| [`sundown-mattermost`](https://github.com/akshxnsh/sundown-mattermost) (fork of Mattermost) | Go server, TypeScript web app | Fills the rest of the night. TODO: confirm it made the final run. |

Every pull request's base is the target fork's own `main`. Sundown has an allowlist that refuses any other repository.

## Stack-agnostic by design

Sundown's core does not know any language. It runs the crew, the run log, the Court checks and the report. Everything language-specific lives in a **per-target adapter**, selected by a config file, `sundown.targets.yml`, at the repo root. An adapter says how to find a target's flags, how to force a flag on in tests, how to build, how to test only what changed, how to find dead code, and which files count as tests.

Two adapters ship:

| Adapter | Build | Tests | Dead code | Test Medic may edit |
| --- | --- | --- | --- | --- |
| Go | `go build ./...` | `go test` per touched package | staticcheck unused-code | `*_test.go` |
| TypeScript | `tsc --noEmit` + eslint on touched projects | `jest <files>` | eslint `no-unused-vars` / knip | `*.test.ts(x)` |

A new stack is a new adapter and a new entry in `sundown.targets.yml`, not a change to the core. TODO: replace this paragraph with the real config keys once T10 lands.

## The crew

Five agents run as one Omega crew, one flag at a time. Court can send a flag back to Surgeon up to 2 times; after that the flag is held.

| Agent | What it does | Allowed to touch |
| --- | --- | --- |
| **Scout** | Finds flags through the target's adapter, applies the repo's own removal rule (stage, age, still on by default), reads each flag's linked issue, and records the tests that pass with the flag forced on. Queues the flag with evidence, or holds it with a reason. | Read-only |
| **Surgeon** (Tirion) | Runs `tirion --prompt` in a fresh worktree on branch `sundown/<flag>`. Keeps the "on" path, deletes the "off" path and the flag itself. | Non-test source files (never generated files) |
| **Test Medic** (Tirion) | A second Tirion session that fixes tests which switched the flag. | Test files only, as the adapter defines them |
| **Court** | Runs five checks, opens the pull request into the fork's `main`, and waits for the SonarQube gate. Returns "ready", "send back to Surgeon with reasons", or "held". | Read-only, plus opening the pull request |
| **Night Editor** | Writes the Morning Report from the run log only, and checks every number against the log before posting. | Report file and Discord post |

Boundaries are enforced by checking each diff's file list. A breach is logged and the flag goes back.

**Where the model does and does not decide.** Scout and Court make small model calls only for judgment: Scout reads a flag's linked issue to see whether it is really finished, and Court writes the send-back reasons in plain language. Every verdict is deterministic: boundaries, build, tests, leftovers and the SonarQube gate are exit codes and file lists, and a model can't talk its way past them.

**Court's five checks, in order:** (1) boundaries (including that Grafana's generated toggle files change only by regeneration), (2) the adapter's build command, (3) behaviour: the tests Scout recorded still pass, plus the tests of every touched package, (4) leftovers: no helpers or constants only the removed path used (the adapter's dead-code check), (5) SonarQube gate on the pull request is green.

Sundown never merges. A person merges in the morning, and GitHub will not let them merge a red pull request.

## How Tirion, Omega and SonarQube fit

- **Tirion** writes every source file of Sundown itself, and every code change Sundown makes to a target repo. Prompts and replies are logged in [`docs/tirion-log/`](../tirion-log/).
- **Omega** owns the crew, the handoffs, saved progress and the schedule. Durable runs (`DurableRunController` / `FileDurableRunStore` / `DurableRunWorker`) let a killed run resume without redoing finished steps. TODO: confirm final API names used, budget and Omega Memory (T15, may be cut).
- **SonarQube Cloud** gates every pull request (default gate, never loosened). A red gate sends the flag back to Surgeon with the SonarQube issue keys and messages in a new Tirion prompt.

## Setup

TODO: verify every step on a clean machine at T19.

Requirements: Node 22.18+ (built on 22.24), Go (the version the target's `go.mod` needs), Yarn and Node for the TypeScript adapter, Git, Docker, `gh`, `staticcheck`, and [Tirion](https://www.tirioncode.com/) signed in. Omega's README says Windows support is partial; Sundown worked natively on Windows in our spike, and WSL or Linux is the safe choice. TODO: confirm at T19.

```bash
git clone https://github.com/akshxnsh/sundown.git
cd sundown
npm install            # TODO: confirm; only @future-agi/* Omega packages, never @omega/*
cp .env.example .env   # fill in values locally; .env is never committed
```

`.env` holds (names only in `.env.example`): `GITHUB_TOKEN`, `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, optional `DISCORD_WEBHOOK_URL`. Tirion uses its own saved sign-in. Scout's and Court's small judgment calls need a model key. TODO: name the variable once T13 settles it.

## Run

```bash
# TODO: final commands from T13 / T20
npm test                      # unit tests
node src/cli/oneflag.ts ...   # one flag end to end (T7-T9)
npm run night                 # TODO: Omega-scheduled run, starts at 11 PM
```

The official run starts from Omega's schedule with no human input. Approvals are off, every step has a time limit, and a stuck step becomes "held" instead of a hang. The timestamped run log is at `runs/<date>/log.jsonl` (TODO: link the official night), with the Morning Report next to it.

## Pull-the-plug test

Kill Sundown mid-edit, restart it, and the run continues: finished steps are skipped (the log says which), and Tirion resumes the **same half-done session** by id (`tirion --resume <id>`). Resumed runs can exit 1 with empty output even when the work finished, so Surgeon checks the diff and tests, never Tirion's exit code.

```bash
make plug-test    # TODO: judge kit, Docker, one small Go flag, automatic kill and restart
```

The plug test is run on a short separate run, never on the official 6-hour run, so the unattended count stays intact.

## Morning Report

A SAMPLE of the layout is in [`morning-report-sample.md`](morning-report-sample.md) and the dashboard design is in [`dashboard-spec.md`](dashboard-spec.md). Night Editor generates a static HTML dashboard (night timeline with the crash/restart gap, summary tiles, one "sunset notice" card per removed flag, held flags with evidence, and a **What went wrong** panel) plus a Markdown copy in `runs/`. TODO: link the published page and the official run's report. Overnight numbers go here once real: **TODO** pull requests ready, dead lines removed, flags held/failed, cost, run time.

## Models the agents use

Tirion runs on its `claude_code` provider with `claude-sonnet-5-5` at medium effort, on the Claude Pro plan (no API key). Because that provider's stream can drop on longer tasks, every Tirion step is short and single-purpose, retried with `--resume`, and checked by diff and tests. Scout's and Court's judgment calls: TODO model and provider from T13.

## AI tools used to build this

1. **Tirion** (Sonar): main tool. Wrote all of Sundown's source code via headless `tirion --prompt`. Session history and the prompt/reply log are in `docs/tirion-log/`.
2. **Claude Code** (Anthropic, secondary tool): wrote the prompts that drive Tirion, ran shell commands, read results and steered, and wrote docs and config. It wrote no Sundown source code except tiny fixes logged in `docs/decisions.md`.
3. **Omega** (Future AGI): runs the agent crew at runtime.
4. **SonarQube Cloud**: analysis and quality gate on every change.

## Links

- SonarQube Cloud project: TODO link `akshxnsh_sundown`
- Demo video: TODO
- Morning Report: TODO
- Example pull requests (one Go, one TypeScript): TODO
- Decisions and findings: [`docs/decisions.md`](../decisions.md)

## License

Apache-2.0, see [LICENSE](../../LICENSE).
