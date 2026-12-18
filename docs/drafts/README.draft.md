# Sundown: stale feature flag removal, overnight

> DRAFT for the final README.md. Items marked **TODO** need real numbers or facts from the official night run. Copy this over `README.md` at T21 and delete this note.

Sundown removes **stale feature flags** from real Go code overnight and opens one pull request per flag for a person to review in the morning. It never merges, never sends anything upstream, and GitHub keeps each pull request locked until the SonarQube Cloud quality gate passes.

Built for the WeMakeDevs **Night Shift** hackathon with Tirion (Sonar), Omega (Future AGI) and SonarQube Cloud.

## Why this chore

A feature flag is an on/off switch around new code. Once a flag has been on for everyone, the switch and the old "off" path are dead code, and nobody goes back to delete them. Every release adds more. Uber's Piranha removed [around two thousand stale flags](https://www.uber.com/blog/piranha/), and [Sonar's own blog](https://www.sonarsource.com/blog/more-feature-flags-less-tech-debt/) describes the same cleanup as a source of tech debt (Sonar acquired Gitar, whose first product automated it).

Sundown targets two real Go codebases, as forks/imports only:

| Target | Role |
| --- | --- |
| [`sundown-gitaly`](https://github.com/akshxnsh/sundown-gitaly) (import of GitLab's Gitaly) | First target, demo and judge kit |
| [`sundown-mattermost`](https://github.com/akshxnsh/sundown-mattermost) (fork of Mattermost server) | Fills the rest of the night. TODO: confirm it made the final run. |

Every pull request's base is the target fork's own `main`. Sundown has an allowlist that refuses any other repository.

## The crew

Five agents run as one Omega crew, one flag at a time. Court can send a flag back to Surgeon up to 2 times; after that the flag is held.

| Agent | What it does | Allowed to touch |
| --- | --- | --- |
| **Scout** | Reads the flag file and each flag's linked issue, applies the repo's own removal rule, records the tests that pass with the flag forced on. Queues the flag with evidence, or holds it with a reason. | Read-only |
| **Surgeon** (Tirion) | Runs `tirion --prompt` in a fresh worktree on branch `sundown/<flag>`. Keeps the "on" path, deletes the "off" path and the flag itself. | Non-test source files |
| **Test Medic** (Tirion) | A second Tirion session that fixes tests which switched the flag. | `*_test.go` only |
| **Court** | Runs five checks, opens the pull request into the fork's `main`, and waits for the SonarQube gate. Returns "ready", "send back to Surgeon with reasons", or "held". | Read-only, plus opening the pull request |
| **Night Editor** | Writes the Morning Report from the run log only, and checks every number against the log before posting. | Report file and Discord post |

Boundaries are enforced by checking each diff's file list. A breach is logged and the flag goes back.

**Court's five checks, in order:** (1) boundaries, (2) `go build ./...`, (3) behaviour: the tests Scout recorded still pass, plus the tests of every touched package, (4) leftovers: no helpers or constants only the removed path used (staticcheck unused-code), (5) SonarQube gate on the pull request is green.

Sundown never merges. A person merges in the morning, and GitHub will not let them merge a red pull request.

## How Tirion, Omega and SonarQube fit

- **Tirion** writes every source file of Sundown itself, and every code change Sundown makes to a target repo. Prompts and replies are logged in [`docs/tirion-log/`](../tirion-log/).
- **Omega** owns the crew, the handoffs, saved progress and the schedule. Durable runs (`DurableRunController` / `FileDurableRunStore` / `DurableRunWorker`) let a killed run resume without redoing finished steps. TODO: confirm final API names used, budget and Omega Memory (T15, may be cut).
- **SonarQube Cloud** gates every pull request (default gate, never loosened). A red gate sends the flag back to Surgeon with the SonarQube issue keys and messages in a new Tirion prompt.

## Setup

TODO: verify every step on a clean machine at T19.

Requirements: Node 22.18+ (built on 22.24), Go (the version the target's `go.mod` needs; Gitaly needs 1.26+), Git, Docker, `gh`, `staticcheck`, and [Tirion](https://www.tirioncode.com/) signed in.

```bash
git clone https://github.com/akshxnsh/sundown.git
cd sundown
npm install            # TODO: confirm; only @future-agi/* Omega packages, never @omega/*
cp .env.example .env   # fill in values locally; .env is never committed
```

`.env` holds (names only in `.env.example`): `GITHUB_TOKEN`, `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, optional `DISCORD_WEBHOOK_URL`. Tirion uses its own saved sign-in. TODO: add the agents' model API key variable once T13 settles it.

## Run

```bash
# TODO: final commands from T13 / T20
npm test                      # unit tests
node src/cli/oneflag.ts ...   # one flag end to end (T7-T9)
npm run night                 # TODO: Omega-scheduled run, starts at 11 PM
```

The official run starts from Omega's schedule with no human input. Approvals are off, every step has a time limit, and a stuck step becomes "held" instead of a hang. The timestamped run log is at `runs/<date>/log.jsonl` (TODO: link the official night), with the Morning Report next to it.

## Pull-the-plug test

Kill Sundown mid-edit, restart it, and the run continues: finished steps are skipped (the log says which), and Tirion resumes the **same half-done session** by id (`tirion --resume <id>`).

```bash
make plug-test    # TODO: judge kit, Docker, one Gitaly flag, automatic kill and restart; works with an API key
```

The plug test is run on a short separate run, never on the official 6-hour run, so the unattended count stays intact.

## Morning Report

Night Editor generates a static HTML dashboard (night timeline with the crash/restart gap, summary tiles, one "sunset notice" card per removed flag, held flags with evidence, and a **What went wrong** panel) plus a Markdown copy in `runs/`. TODO: link the published page and the official run's report. Overnight numbers go here once real: **TODO** pull requests ready, dead lines removed, flags held/failed, cost, run time.

## Models the agents use

TODO: fill from T13 (agent model and provider per agent). Known today: Tirion runs on the `claude_code` provider with `claude-sonnet-5-5` (Claude Pro plan, no API key).

## AI tools used to build this

1. **Tirion** (Sonar): main tool. Wrote all of Sundown's source code via headless `tirion --prompt`. Session history and the prompt/reply log are in `docs/tirion-log/`.
2. **Claude Code** (Anthropic, secondary tool): wrote the prompts that drive Tirion, ran shell commands, read results and steered, and wrote docs and config. It wrote no Sundown source code except tiny fixes logged in `docs/decisions.md`.
3. **Omega** (Future AGI): runs the agent crew at runtime.
4. **SonarQube Cloud**: analysis and quality gate on every change.

## Links

- SonarQube Cloud project: TODO link `akshxnsh_sundown`
- Demo video: TODO
- Morning Report: TODO
- Example pull requests: TODO
- Decisions and findings: [`docs/decisions.md`](../decisions.md)

## License

Apache-2.0, see [LICENSE](../../LICENSE).
