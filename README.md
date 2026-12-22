# Sundown: stale feature flags, removed overnight

Sundown removes **stale feature flags** from real Go and TypeScript code overnight and opens one pull request per flag for a person to review in the morning. It never merges, and it only opens pull requests into our own forks.

## What Sundown is

A five-role crew runs one flag at a time, on [Omega](https://www.npmjs.com/package/@future-agi/omega-core)'s durable runtime. The roles are described in our own code (`src/crew/crew.ts`) and run as Omega workflow steps; Omega saves a checkpoint after each step and resumes from the last checkpoint after a kill (`src/crew/omega.ts`). The roles are workflow steps, not model-backed Omega agents: the only model calls are Tirion sessions.

| Agent | What it does |
| --- | --- |
| **Scout** | Finds flags with a built-in finder or the target's flag card, checks that each is on by default and old enough (when the target has a flag-age source; a flag whose age is unknown is held, not passed), and records the tests that pass with the flag on. Queues the flag with evidence, or holds it with a reason. Read-only. |
| **Surgeon** | Runs Tirion in a fresh branch `sundown/<flag>`: keeps the "on" path, deletes the "off" path and the flag. Touches non-test source only, never generated files. |
| **Test Medic** | A second Tirion session that fixes tests which switched the flag. Touches test files only, as the adapter defines them. |
| **Court** | Checks boundaries, build, tests, leftovers (dead code), opens the pull request into the fork's `main`, and waits for the SonarQube gate. Verdict: ready, send back to Surgeon with reasons (limited retries), or held. |
| **Night Editor** | Writes the Morning Report (Markdown and HTML dashboard) from the run log. |

- One pull request per flag, base is the target fork's own `main` (Mattermost uses `master`, set in its target entry). The GitHub tool only allows the target's repo.
- Every pull request stays locked until the SonarQube Cloud quality gate passes.
- SonarQube checks bugs, security and code quality. Tests are run by Sundown itself, before and after each change.
- **A person merges. Sundown never merges.**

## How the crew works on Omega

With the default switches (see below), each flag is one Omega graph:

```
scout -> surgeon -> courtCheck -> testMedic -> courtVerdict -> report
              ^                                     |
              +------ send back (at most 3 passes) -+
```

- **Handoffs are Omega edges.** Each edge has a label (for example "Court sends the flag back to Surgeon with the reason") and the `handoff` log lines are read from Omega's own checkpoint events (`source: "omega"`). Scout holding a flag goes straight to `report`.
- **Court is three steps plus a loop.** `courtCheck` runs the boundary, build, test and leftovers checks and opens the draft PR. `testMedic` repairs tests. `courtVerdict` reads the PR's SonarQube gate result and open issue keys and either hands the verdict to Night Editor (`report`) or sends the flag back to Surgeon with those reasons over a loop edge, at most 3 passes. If the passes run out, a fallback edge goes to `report` with the flag held. A kill during pass 2 resumes pass 2 and does not rerun pass 1's steps.
- **Every Tirion call is an Omega-supervised worker.** Surgeon, Test Medic and Scout's Tirion calls run through Omega's `SubagentSupervisor` (`src/crew/omegaWorkers.ts`), so each edit is an Omega delegation from a role to a Tirion session, stored per flag in `runs/crew/<run-id>/omega/sessions/<flag>.json`. Stored output is trimmed to the last 64 KiB per stream; the full Tirion output stays in Sundown's run log.
- **Scout's scan is an Omega workflow too.** One checkpointed step per candidate flag (`examine-000`, `examine-001`, ...). The ranked candidate list is saved once (`scout/<repo>/candidates.json`), so after a kill the scan continues at the next candidate from the same list even if the base branch has moved. A scan that did not finish throws instead of returning a partial queue.
- **Run store.** Each finished or stopped flag run (and each scan) is saved to Omega's `FileWorkflowRunStore` at `runs/crew/<run-id>/omega/workflow-runs.json`, with a trace file `traces.json` next to it. Both are written unencrypted so anyone can list them: `npx @future-agi/omega workflow list --run-store runs/crew/<run-id>/omega/workflow-runs.json`. A process killed hard saves no record when it dies; the resumed run saves one (`resumed: true`).
- **The night cannot end quietly.** A `heartbeat` event is written every 10 minutes, even during a usage-limit wait. The night ends as soon as every repo's flags are finished, and the `night_end` event says why it ended.

### Switches and fallback

`sundown.omega.json` holds four booleans, all `true` in this repo:

| Switch | When on |
| --- | --- |
| `tirionWorker` | Tirion calls run as Omega-supervised workers |
| `runStore` | runs are saved to Omega's run store, with a trace file; handoffs come from Omega events |
| `courtGraph` | each flag is the graph above; off means the earlier five linear steps with Court's whole loop inside one `court` step |
| `scoutGraph` | Scout's scan is a resumable Omega workflow; off means the plain scan that restarts from the first candidate |

`SUNDOWN_OMEGA_OFF=1` in the environment forces every switch off, and a missing `sundown.omega.json` means all off. The switches a run starts with are written to its `meta.json` and a `resume` always uses those, never the current file, so a run keeps the shape it started with. With the switches off the log events and files are the same as before Omega v2.

### Live page

`node src/cli/watch.ts` serves a read-only page for the current run at `http://127.0.0.1:4400/` (loopback only). Options: `--run-id <id>`, `--port <n>`, `--runs-dir <dir>`. It is a separate process that only reads the run log and Omega's files and writes nothing.

## How a night works

1. Start the run (optionally with `--schedule HH:MM` to wait for a local time).
2. Scout reads the target and queues flags (`--flags N` caps how many).
3. For each queued flag the graph above runs: Surgeon edits, Court checks and opens a draft pull request, Test Medic repairs tests, then Court waits for the SonarQube gate. A failing check sends the flag back to Surgeon with the reasons (at most 3 passes); a flag that cannot pass is held.
4. Night Editor writes the report from the run log, which is written to `runs/<date>/<run-id>.jsonl`.

Verdicts are exit codes and file lists, not model opinions.

## Targets

Targets are forks only, configured in `sundown.targets.yml`:

| Target key | Repo | Adapter |
| --- | --- | --- |
| `grafana-go` | [akshxnsh/sundown-grafana](https://github.com/akshxnsh/sundown-grafana) (Grafana, Go) | `go` |
| `grafana-ts` | akshxnsh/sundown-grafana (Grafana, TypeScript) | `typescript` |
| `mattermost` | [akshxnsh/sundown-mattermost](https://github.com/akshxnsh/sundown-mattermost) (Mattermost, Go server) | `go` |

Two adapters exist, `go` (`src/targets/go.ts`) and `typescript` (`src/targets/typescript.ts`). The core knows no language; an adapter says how to build, test touched code, find dead code and which files are tests.

**Add a target:** add an entry to `sundown.targets.yml` with the keys the existing entries use: `repo`, `adapter` (`go` or `typescript`), `localDir` (local clone), `container`, `flagDiscovery` (`globs`, `onByDefault`, `ageSource`, and for a new repo a flag card, below), optional `regenerate` and `generatedPaths` (generated files Surgeon must not hand-edit), `build` (command as a list) and `buildTimeoutSec`. Optional keys seen in use: `baseBranch`, `workDir`, `setup`, `network`. A new language needs a new adapter in `src/targets/`.

**Flag card:** Scout has two built-in flag finders, for Grafana's `registry.go` and Mattermost's `SetDefaults`. A repo that writes its flags any other way needs a flag card under `flagDiscovery`: `globs` (the files to look in), `entryPattern` (a regex that matches one on-by-default flag, with a `name` group and an optional `stage` group), `stageOk` (the stage labels that mean finished) and `forceOnHint` (how a test forces a flag on). The setup command writes the card for you: put the target entry in the file, then run

```
node src/cli/learn.ts --target <name> --targets-file <this folder>/sundown.targets.yml
```

Tirion reads the repo and proposes the card, code checks it against the real files and prints the flags it finds, and it is saved only after you type `y`. It is run once per repo by a person, never during a night. So adding a Go or TypeScript repo means a target entry and a card; an adapter is only needed for a new language. Flags kept in a database or an online service are not in the code, so Scout cannot find them.

### Add a language

1. Create `src/targets/<name>.ts` exporting a `TargetAdapter` (interface in `src/targets/adapter.ts`). Copy `go.ts` or `typescript.ts`: path predicates, build/test/dead-code commands as argument arrays, output parsers, `validateUnit`, `unitsFor`.
2. Register it in `src/targets/index.ts` (the `ADAPTERS` map and an export). The name is what `adapter:` in the config refers to.
3. Add one entry to `FIXTURES` in `src/targets/conformance.test.ts`: example paths, good units, and sample outputs saved under `fixtures/adapters/<name>/` (`test-output.txt`, `no-tests.txt`).
4. Add a target entry to `sundown.targets.yml` that uses the new adapter.
5. Run `node src/cli/targets.ts check [--targets-file path]`. It prints `ok`, `WARN` or `FAIL` per target and exits 1 on a `FAIL`. A missing clone, or a build/regenerate binary missing on the host when the target runs in a container, is only a `WARN`.
6. Run `node --test src/targets/conformance.test.ts`, then `npm test`.

## Run

Requires Node 22.18+, Git, Docker, `gh`, and [Tirion](https://www.tirioncode.com/) signed in.

```bash
npm install
cp .env.example .env     # fill in locally; never commit .env
npm test                 # unit tests

node src/cli/run.ts start --target grafana-go --flags 5
node src/cli/run.ts start --target grafana-go --flags 5 --schedule 23:00   # wait for 23:00 local time
node src/cli/run.ts resume --run-id <run-id>
```

Other `start` options: `--budget USD`, `--run-id <id>`, `--targets-file <path>`. The CLI never prompts and prints one JSON line of counts.

**Resume after a kill:** `resume --run-id <id>` reads the saved run in `runs/crew/<id>/` (its `meta.json` for the switches, the Omega checkpoints for progress), skips steps that already finished and continues the rest. `node src/cli/watch.ts` shows the run live in a browser while it runs.

Other commands: `node src/cli/scout.ts`, `node src/cli/oneflag.ts` (one flag end to end), and `node src/cli/editor.ts --log <jsonl> --out <dir>` (report from a run log).

## Judge kit

```bash
make plug-test                                          # kills and restarts a run (scripts/plug-test.mjs)
docker build -t sundown-judge . && docker run --rm sundown-judge
```

The second command is also `make docker-plug-test`.

## Pacing and Pro-limit pause

Tirion runs on a subscription plan with no API key, so Sundown waits instead of spending. The pacer allows at most 60 Tirion calls per rolling hour and pauses 30 seconds between flags. When Tirion reports a usage or rate limit, the step waits and retries with a growing backoff (60 s, 5 min, 15 min, 30 min, 1 h), logs a `limit_pause` event, and does not count the wait against the step's time limit. If the limit has not cleared after 4 hours of waiting, the flag is held.

## Safety rules

- Never merges; never sends anything upstream (allowlisted repo, our fork's base branch only).
- Never loosens the SonarQube gate; a red gate sends the flag back with the issues.
- Boundaries are checked on each diff's file list: Surgeon cannot touch tests or generated files, Test Medic only tests.
- A stuck or failing flag is **held** with a reason instead of waiting for a person. Runs never prompt.

## Environment variables

From `.env.example` (names only): `GITHUB_TOKEN`, `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `DISCORD_WEBHOOK_URL` (optional). Tirion uses its own saved sign-in. Optional overrides read by the code: `SUNDOWN_GO_DOCKER` (Go container image), `GIT_BIN`, `GO_BIN`, `DOCKER_BIN`, and `SUNDOWN_FAKE`, `SUNDOWN_FAKE_REPO`, `SUNDOWN_FAKE_EFFECTS` for offline fake runs, and `SUNDOWN_OMEGA_OFF=1` (all Omega switches off).

## Built with

1. **Tirion** (Sonar), the main coding tool: every source file was written by Tirion headless (`tirion --prompt`), except the hand edits logged in [`docs/decisions.md`](docs/decisions.md). Logs are in [`docs/tirion-log/`](docs/tirion-log/).
2. **Claude Code** (Anthropic), a secondary tool: wrote the prompts and ran the commands. Exceptions are logged in [`docs/decisions.md`](docs/decisions.md).
3. **Omega** (`@future-agi/omega-core` 1.5.0) for the durable night: workflow graphs with labelled handoff and loop edges, checkpoints and resume after a kill, `SubagentSupervisor` for every Tirion call, `FileWorkflowRunStore` and `FileTraceSink` (`src/crew/omega.ts`, `src/crew/omegaWorkers.ts`). The five roles are Omega workflow steps whose descriptions live in `src/crew/crew.ts`; they are not model-backed Omega agents. **Omega Memory** (`SqliteMemoryStore`) keeps the lessons the crew learns from failed checks, tagged by repo or `general` and kept across nights (`src/crew/lessons.ts`).
4. **SonarQube Cloud** for the quality gate on every pull request.
5. **Models:** Surgeon and Test Medic edits go through Tirion (its configured provider, see [`docs/decisions.md`](docs/decisions.md)). Scout and Court decide by rules and exit codes; their optional model hooks (a linked-issue check, a plain-language reason for a send-back) are not connected, so no model call is made for them. The model Tirion uses is Claude Sonnet 5.5 (`claude-sonnet-5-5`), through Tirion's Claude Code provider.

## License

Apache-2.0, see [LICENSE](LICENSE).
