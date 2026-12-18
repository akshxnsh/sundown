# Review 1: Tirion's T6–T9 code and SonarQube results

Read-only review (2026-12-18/19). Each finding is a ready-to-paste Tirion prompt. Ordered by priority. Fix in this order; re-run `npm test` after each.

SonarQube Cloud `akshxnsh_sundown` main: **quality gate ERROR** (new_security_rating 4, actual value). 15 open issues: 10 security vulnerabilities, 5 code smells; see S1–S3. The plan needs the gate green on main, so S1 comes first.

## P1: will break the night run

**F1. Log redaction removes the SonarQube issue keys.** `redact()` in `src/log.ts` redacts any key matching `/token|key|secret|password/i`, and `sonarIssueKeys` matches, so every send-back is logged as `[redacted]`. The plan needs issue keys in the log, report and video. (Also redacts `flagKey`-style names.)
> Prompt: In src/log.ts, `redact` replaces the value of any key matching /token|key|secret|password/i, which wrongly hides `sonarIssueKeys`. Change it to redact only exact secret-like names (case-insensitive: token, apiKey, api_key, secret, password, authorization, SONAR_TOKEN, and names ending in "Token" or "Secret"), and keep `sonarIssueKeys`, `sessionId` and `tirionSessionId` visible. Also redact string VALUES that contain a `SONAR_TOKEN`/`GH_TOKEN`/`GITHUB_TOKEN` env var's value, if set. Add tests proving `sonarIssueKeys` survives and `{token:"x"}` is redacted. Run npm test.

**F2. Nothing pushes the branch, and nothing guards where it is pushed.** `github.ts` opens PRs but there is no push step, and the repo's `origin` in a worktree could be upstream Gitaly or Mattermost.
> Prompt: In src/tools/github.ts add `pushBranch({repoDir, repo, branch})`: first read `git remote get-url origin`, refuse unless it matches https://github.com/<repo>(.git) or git@github.com:<repo> for a repo in the allowlist, and refuse any branch not starting with `sundown/`. Push with `git push --force-with-lease origin <branch>` (retry-safe). Never push main. Add tests with an injected runner for: allowed, wrong remote (upstream), wrong branch name.

**F3. A baseline test deleted by Surgeon passes silently.** In `checkBehaviour`, `go test -run '^(A|B)$'` exits 0 with "no tests to run" if the test no longer exists, and the run also passes if only some of the names exist.
> Prompt: In src/agents/court.ts `checkBehaviour`, add `-v -count=1` to the baseline `go test` commands and parse `--- PASS: <name>` lines. Fail the check if any baseline test name has no `--- PASS` (reason: "baseline test X did not run"), and also fail on "no tests to run". Parse top-level test names only. Add tests with a fake runner covering: all pass, one missing, none ran.

**F4. Stale or missing SonarQube gate is treated as a real verdict.** (a) After a send-back and re-push, the PR's gate can still show the previous analysis, so Court may read the old result. (b) A PENDING timeout, 401/403/5xx or network error becomes a failed check, so `decideVerdict` sends Surgeon back with no actionable reason, burning retries on an infra problem; thrown errors crash the step.
> Prompt: In src/tools/sonar.ts, make `waitForGate(prNumber, {headSha})` accept the PR head commit and only accept a gate once `/api/project_pull_requests/list?project=<key>` shows that PR's `commit.sha` equals headSha and `analysisDate` exists (otherwise keep polling). Never throw from waitForGate on 401/403/5xx/network: return `{status:"UNAVAILABLE", timedOut}` after the timeout. In src/agents/court.ts `checkSonar`, map PENDING/UNAVAILABLE/NONE to a check with `infra:true`; in `decideVerdict` an infra-only failure returns `held` (reason "SonarQube result unavailable"), not `retry`. Update types.ts (`infra?: boolean` on checks). Add tests for stale sha, timeout, 403.

**F5. `gh pr checks` exits non-zero when checks are pending or failing, and `gh()` throws on any non-zero exit.** `getPrChecks` would throw exactly when it is needed.
> Prompt: In src/tools/github.ts `getPrChecks`, accept exit codes 0, 1 and 8 from `gh pr checks --json name,state` when stdout parses as JSON; throw only otherwise. Add a test with a runner returning code 8 and JSON.

**F6. Surgeon commits whatever is in the tree and treats a failed Tirion run as fine.** `git add -A` can commit build outputs, `.tirion/` state or stray files; a timed-out or failed Tirion run still gets committed as a "result".
> Prompt: In src/agents/surgeon.ts, (1) before committing, list untracked and modified files and exclude from the commit anything outside the repo's tracked source (ignore `.tirion*`, `*.exe`, `*.test`, `*.out`, `vendor/`-new, files over 1 MB); log excluded paths as `skip` events. (2) If `result.ok` is false after the retries, still commit only if `go build ./...` is attempted by Court later, but log `tirion_not_ok` with outcomeStatus and exitCode and include it in the returned `SurgeryResult` as `tirionOk: boolean`. (3) Replace the thrown "Surgeon made no changes" with a returned result flagged `noChanges: true` so the caller can hold the flag instead of crashing the step. Update types.ts and tests.

## P2: resilience for 6 unattended hours

**F7. A Tirion run that crashes before its stream header is never retried.** In `runTirion`, retry requires `sessionId`; exit 75 (connection lost, safe to rerun) and early crashes just stop. Also every retry reuses the same timeout, there is no total budget, and the "Continue the task" prompt gives Tirion no hint what was missing.
> Prompt: In src/tools/tirion.ts, retry with the original prompt (fresh, no `--resume`) when there is no sessionId and the exit code is 75, -1 or null; add `backoffSec` (5, 20) between attempts; add `totalBudgetSec` (default 1800) after which no further attempt starts; on resume use the prompt "Continue the task. Re-run `go build ./...` and report." Treat exit 3 (unknown session id) as: drop the resume id and start fresh. Add tests with src/tools/fake-tirion.mjs for each case.

**F8. Timeout kill only kills the direct child, and the node-side timer is SIGKILL with no Windows tree kill.** Orphaned `go`/`tirion` children can keep files locked and block the next flag's branch switch.
> Prompt: In src/tools/tirion.ts reuse the process-tree kill from src/agents/court.ts (move `killTree` and the default runner into src/tools/proc.ts and import it from both). Make the node timer fire at timeoutSec + 15 s and kill the tree.

**F9. Surgeon branch handling after a kill.** `git switch` fails if a previous run left a dirty tree on another branch, and `baseBranch` is never refreshed. The session file is only honoured while there are no commits, but is never cleared, so a stale id may be reused for a re-created branch.
> Prompt: In src/agents/surgeon.ts, before `git switch`, if the tree is dirty and HEAD is not `sundown/<flag>`, run `git stash push -u -m sundown-autostash` and log it. Delete the session file after a successful commit. Use `git fetch origin main` when a remote exists and branch from `origin/main`. Add tests with a temp git repo.

**F10. Court check 4 (leftovers) does not exist.** The `CourtVerdict` type lists it, but no function runs it. The plan promises a staticcheck unused-code check.
> Prompt: In src/agents/court.ts add `checkLeftovers({repoDir, baseRef, touchedPackages, runner})`. Run `staticcheck -checks U1000 <pkgs>` on the branch and on baseRef (use `git worktree add` for the base in a temp dir, and remove it afterwards). Fail only for findings that are new relative to base, listing file:line and symbol, so Surgeon can act on the reason. Add it to `runChecks123` as check 4 (rename the helper `runChecks1234`, keep the old export as an alias), with tests using a fake runner.

**F11. Sonar issue list is capped at 100 and mixes older issues.**
> Prompt: In src/tools/sonar.ts `getPullRequestIssues`, page with `p=` until all issues are read and add `inNewCodePeriod=true`. Add a test with 2 pages.

**F12. No check ties Court to a real PR yet.** git log has "T9 code" but no real gated PR in `sundown-gitaly`, which is the T9 done check, and `oneflag.ts` stops after check 3.
> Prompt: Extend src/cli/oneflag.ts with `--open-pr` (needs `--fork akshxnsh/sundown-gitaly`): after checks 1–4 pass, call pushBranch, openPullRequest (body from buildPrBody), then checkSonar with the PR head sha, then decideVerdict, and print the verdict JSON. Without the flag, behaviour is unchanged. Test with injected fakes only; the live run is done by hand.

## P3: SonarQube findings on main (gate currently ERROR)

All come from the scanner on commits up to `54cde14`. The gate fails on `new_security_rating` (actual 4 = critical).

**S1. `tssecurity:S8689` CRITICAL, `src/cli/oneflag.ts:79`, "Sensitive Data Disclosure via logs".** Taint flow: `tirionSessionId` printed by `console.log` is traced back to a "confidential" source at `surgeon.ts:70` (the session file read). Fix by treating the id as validated, non-secret data and not printing the whole saved JSON.
> Prompt: SonarQube issue AaKKvaeumly3cZBwarFO (tssecurity:S8689, CRITICAL, src/cli/oneflag.ts:79): sensitive data disclosure via logs. In src/agents/surgeon.ts validate any session id read from disk or from Tirion output against /^[A-Za-z0-9_-]{8,128}$/ (discard and start fresh if it does not match) and build `SurgeryResult.tirionSessionId` only from the validated value. In oneflag.ts print only the fields of SurgeryResult and checks, never raw objects. Do not add suppression comments. Run npm test.

**S2. `tssecurity:S8707` Path Traversal (7 issues) and `tssecurity:S8705` Command Argument Injection (3).** Keys: AaKKvacgmly3cZBwarFI, ...FJ (src/log.ts:38-39), ...FL/FM (src/tools/tirion.ts:85), ...FS/FT/FU (src/agents/surgeon.ts:24,70), ...FQ (src/agents/court.ts:32). The flagged inputs are the CLI-supplied repo dir, flag name, session id and file paths.
> Prompt: Fix SonarQube issues AaKKvacgmly3cZBwarFI, AaKKvacgmly3cZBwarFJ, AaKKvaeimly3cZBwarFL, AaKKvaeimly3cZBwarFM, AaKKvae9mly3cZBwarFS, AaKKvae9mly3cZBwarFT, AaKKvae9mly3cZBwarFU, AaKKvae3mly3cZBwarFQ (path traversal and argument injection). Add src/validate.ts exporting `safeFlagName` (/^[a-z0-9_]+$/i, max 80), `safeSessionId`, `safeBranch` (must start with `sundown/`), and `resolveInside(base, p)` which resolves a path and throws if it escapes `base`. Use them in log.ts (log file path inside the runs dir), tirion.ts (`--cd`, `--resume`), surgeon.ts (flag, session file path under .git/sundown, git args after `--`) and court.ts (git refs and package paths must match /^\.(\/[\w.-]+)*$/). Pass git refs after `--` where git allows. Do not add NOSONAR comments. Run npm test.

**S3. Minor.** `typescript:S4036` PATH (AaKKvae9mly3cZBwarFR surgeon.ts:24; AaKKvae3mly3cZBwarFP court.ts:19; spike files plug-test.mjs, workflow.mjs); `typescript:S7737` github.ts:28 (AaKKvaeomly3cZBwarFN); `typescript:S8786` sonar.ts:16 regex `/\/+$/` (AaKKvaecmly3cZBwarFK).
> Prompt: Fix SonarQube issues AaKKvaeomly3cZBwarFN (github.ts:28: don't use an object literal as default parameter; destructure `opts?: {...}` instead) and AaKKvaecmly3cZBwarFK (sonar.ts:16: replace `.replace(/\/+$/, "")` with a loop that strips trailing "/" characters). For the PATH hotspot-style findings (AaKKvae9mly3cZBwarFR, AaKKvae3mly3cZBwarFP): resolve `git` and `go` to absolute paths once at startup (env `GIT_BIN`/`GO_BIN`, otherwise `which`), and pass those to spawn. Delete the `spike/` folder's .mjs files from the Sonar scan via `sonar.exclusions=spike/**` in sonar-project.properties (spike code is not shipped; do not touch the quality gate).

After S1–S3, push and confirm main shows gate OK and the issue count is 0 before the video clip "Tirion flags and fixes a SonarQube issue" (V2); the S1 fix itself is a good V2 take.

## Notes (not findings)
- `fail-on-ask` plus `ok` requiring `completed` plus git verification is the right trust model; keep it.
- `behaviour` check splits subtests to their parent, fine. Court check order and the retry limit (retry twice, then held) match the plan.
- `getPullRequestGate` treats an empty `projectStatus` as pending: correct.
