# Review 3: enhancements beyond speed (2026-12-19, main at f63d2c3)

Read-only review of `src/`, `scripts/`, the README and the hackathon rules (https://www.wemakedevs.org/hackathons/nightshift/rules). No source was edited. Every item is a Tirion prompt in `prompts/enhance/` (prepend `prompts/next/COMMON.txt`, same recipe as `prompts/next/README.md`). Speed work lives in another thread; nothing here trades quality for speed, and none of it touches the SonarQube gate, Court's checks or the plug test (E4 and E6 only add evidence around them).

Rules that drive the ranking: agents must run unattended **at least 6 hours with a log**; "faked logs, staged demos" mean disqualification; the video must show Tirion, the agents running and a pull-the-plug test; main must pass the gate. Judging weights from `docs/decisions.md`: Tirion + SonarQube 25, Omega 25, both together 20, real-team trust 20, video 10.

## Ranked list

Impact is on winning or on not being disqualified. Effort is Tirion time for the prompt chain. Risk is the chance the change breaks working code.

| Rank | ID | Enhancement | Impact | Effort | Risk |
| --- | --- | --- | --- | --- | --- |
| 1 | E1a, E1b | **The run really lasts 6+ hours.** Today a run ends when its `--flags N` queue is done (about 35 min per flag, so N must be guessed). Add `--min-hours` (Scout refills the queue until the clock is reached), `--max-hours` (stop starting new flags), a `heartbeat` event every 10 minutes during any wait, a `run_end` event, and the Night Editor report written automatically at the end. | Very high (rule, and the log must be readable) | M | Medium (touches `work()` and `runFlags`) |
| 2 | E4 | **Tamper-evident run log plus `verify-log`.** Each line carries `prev` (sha256 of the previous line). `verify-log` checks the chain, time order, longest silent gap, kills and resumes, and prints "6h 12m span, 2 restarts, chain OK". The Morning Report footer repeats it. Answers "faked logs" before a judge asks. | Very high | S to M | Low |
| 3 | E2a, E2b | **Unattended-ness.** E2a: `scripts/night.mjs` supervisor restarts `run.ts resume` if the process dies on its own, logs `supervisor_restart`, refuses a second copy (lock file). E2b: `doctor` preflight (tokens present by name, Docker up, images present, target clone clean and on base, free disk, Tirion signed in, Sonar and GitHub reachable) that fails in seconds instead of at hour 3. | High | M | Low (new files only) |
| 4 | E3 | **One shared usage-limit wall, and a second pass for infra-held flags.** Today each flag waits for the limit on its own (up to 4 h, then holds), so one limit can hold every remaining flag. Share a `blockedUntil` in the pacer, and after the queue retry once the flags held for infra or limit reasons (never behaviour or Sonar failures). Trial night 12 lost a flag to "PC offline". | High | M | Medium |
| 5 | E5 | **PRs that look like the target team's.** Per-target `pr` config: title template (Grafana merges use "Area: Remove X feature toggle", e.g. "Feature toggles: Remove ... from the registry"), labels, branch prefix. PR body gains a deterministic "How to review" section (read sites removed, generated files regenerated, test files changed, the adapter's test command for the touched units) and a hidden `<!-- sundown: ... -->` marker. Never invents claims. | High (real-team trust 20) | M | Low |
| 6 | E6 | **Morning Report "Start here".** Top section: PRs ranked by review order (small, gate green, no send-backs first) with link and size, "Needs you" list (held flags, one action each), per-PR gate strip, and the verify-log line. Same in Markdown and HTML. | High (AirPods prize, video) | S to M | Low |
| 7 | E7 | **Adapter conformance suite and `targets check`.** One contract test table runs over the Go, TypeScript and fake adapters; `node src/cli/targets.ts check` validates `sundown.targets.yml` (adapter exists, localDir exists, globs match a file, build command resolves). README gets a "Add a language" recipe. Proves stack-agnostic with evidence. | Medium to high (demo, judges reading code) | S | None |

## Not prompted (docs, config or already covered)

- **Night runbook** (`docs/runbook-night.md`, written in this PR by Claude, no source): start time against the Pro reset, Windows sleep settings, one deliberate real kill near hour 2 so the log shows a real unplug, what to screenshot. This matters as much as E1.
- Scout's model call for issue text is unreachable in the real run (already noted in review 2); the README must not claim it reads linked issues.
- `defineCrew` is unused (noted in review 2); the README should say roles and handoffs are Omega workflow steps.
- Cosmetic: `decideVerdict` labels any all-infra failure "SonarQube result unavailable".
- Rejected: a third language adapter before Dec 23 (new surface, no new scoring), loosening any timeout to hide a failure, more Court checks beyond r6a and r6b.

## Order

If the official run starts Dec 21: E1a, E1b, E4, E2a, E2b, E3 before it (these protect the 6-hour rule). E5, E6 and E7 can land after the run starts, but E5 must be in before the PRs the video shows are opened. Each prompt is one concern with its own done check; run the done check, commit, go on.

| Order | Prompt | Depends on | Done check |
| --- | --- | --- | --- |
| 1 | `e4a-log-chain` | none | `node --test src/log.test.ts` |
| 2 | `e4b-verify-log` | e4a | `node --test src/cli/verifylog.test.ts` |
| 3 | `e1a-heartbeat-runend` | none | `node --test src/crew/heartbeat.test.ts src/cli/run.test.ts` |
| 4 | `e1b-min-hours` | e1a | `node --test src/cli/run.test.ts` |
| 5 | `e3-limit-wall-retry` | none | `node --test src/crew/pacing.test.ts src/crew/steps.test.ts` |
| 6 | `e2b-doctor` | none | `node --test src/cli/doctor.test.ts` |
| 7 | `e2a-supervisor` | e2b | `node --test scripts/night.test.mjs` |
| 8 | `e5-pr-conventions` | none | `node --test src/cli/prReport.test.ts src/targets/config.test.ts` |
| 9 | `e6-start-here` | e4b | `node --test src/editor/report.test.ts src/editor/dashboard.test.ts` |
| 10 | `e7-conformance` | none | `npm test` |

Parallel option: e4a/e4b, e6, e7 and e5 touch separate files from the run-loop chain (e1a, e1b, e3); a second thread can take them in its own git worktree.
