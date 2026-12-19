# Speedups for the per-flag pipeline (review only, no code changed)

Scope: Scout, Surgeon, Test Medic, Court (checks, send-backs), SonarQube. Rule applied to every item: **no check is removed, loosened, shortened or skipped, and no model is swapped for a cheaper one.** Anything that trades quality for time is in "Rejected" at the end.

Minutes are estimates from the measured numbers in docs/decisions.md (25-40 min per flag; Tirion call 10-15, Court Docker checks 5-10, Sonar 4-5, send-back ~15). Nothing here was run: this review is from reading the code, and Docker is not available in the cloud. Item S0 exists to turn the guesses into numbers.

## Ranked list

| Rank | Item | Saves per flag (est.) | Effort | Risk | Prompt |
| --- | --- | --- | --- | --- | --- |
| 1 | S1 Fix the Go cache volumes (they point at /root, the image runs as `sundown`) | 3-8 min on every Court run and every Scout baseline, if the cache is cold today | Low | Low | `s1-docker-cache.txt` |
| 2 | S2 Court: fail fast on source references, never redo an identical check | 5-10 min on a retry after an infra failure; 1-3 min after Test Medic; a whole Court pass plus a wasted ~15 min send-back whenever a non-test reference survives | Medium | Low-medium | `s2-court-order-memo.txt` |
| 3 | S3 Send-back reason keeps the exact failure (today cut to 300 characters) | ~15 min each time it avoids a second send-back | Low | Low | `s3-richer-sendback.txt` |
| 4 | S0 Timings in the log (Tirion tool calls, each Court check, Scout) | 0 by itself; shows where the 10-15 min Tirion calls go | Low | None | `s0-timings.txt` |
| 5 | S5 Run leftovers (staticcheck) alongside the behaviour tests; cache base-side findings | 2-5 min | Medium | Medium (Docker Desktop contention) | `s5-parallel-leftovers.txt` |
| 6 | S4 Resume the Surgeon's session on send-back (experiment, default off) | maybe 5-8 of ~15 min per send-back, unproven | Low-medium | Medium | `s4-resume-sendback.txt` |
| 7 | S6 Overlap flag N+1 with flag N's Sonar wait, in git worktrees | 5-10 min per flag amortised, plus Scout hidden | High | Medium-high | `s6-pipeline.txt` |
| - | B Bind-mount hypothesis: `-v <windows dir>:/src` on Docker Desktop is often several times slower than the container's own filesystem | unknown, possibly the biggest Court item | Script only for now | None | `scripts/bench-bindmount.sh` |

Order to run: S1 and S0 first (tiny, independent), then S2 and S3, run `scripts/bench-bindmount.sh` and S1's verify script on the PC, then S5 (after the Sonar-in-parallel change is merged). S4 and S6 only if time remains. Run them like `prompts/next` (cat `prompts/next/COMMON.txt` + the file, log in docs/tirion-log).

## Evaluation of what was already suggested

- **Richer retry prompts with Court's exact failure**: confirmed worth it. `fallbackReason` cuts each check to 300 characters and `checkBuild` keeps the last 40 lines. The reason writer never calls a model (`writeReason` is wired without `askModel` in run.ts), so send-back reasons already cost no Tirion call. Becomes S3.
- **One send-back before hold**: rejected, it lowers the share of flags that reach "ready" (see below).
- **Affected-package-only tests**: Court already runs only the baseline tests by name plus the touched units, so the test side is already narrow. Narrowing the **build** is not safe: removing a registry constant can break any package, so the full `go build ./pkg/...` stays. The gain comes from a warm cache (S1), not a smaller scope.
- **Warm Docker/Go cache**: S1, with a concrete cause (the cache mount is at /root but the image runs as `sundown` since commit 68932c1).

## Per-item tradeoffs

**S1 Cache volumes.** Correctness: unchanged, same commands, same image. Reliability: new volumes start empty, so the first run is still cold; a Go cache that grows large needs `docker volume rm` now and then (disk). If the owner fix is wrong, builds fail loudly (permission denied), not silently, and the verify script catches it before the night. Judge-visible: none. Complexity: a few lines. Needs the image rebuilt on the PC.

**S2 Order and memo.** Correctness: every check still runs on the final tree; the new early flagGone only looks at non-test files and the old full flagGone stays. The risk is a stale memo, so results are keyed by git tree sha, check name and exact command, and only passes are stored, never failures or infra results. Reliability: fewer reruns means fewer chances for Docker to flake. Judge-visible: positive, the Morning Report can show `check_reused` and earlier, more specific send-backs. Complexity: medium, touches courtLoop and realDeps; the existing resume state must keep working (tests listed in the prompt).

**S3 Richer reasons.** Correctness: no change to verdicts. Worse: longer prompt (up to 6000 characters). The decisions log says Tirion's stream dropped on longer runs, but those were run length, not a prompt of this size; cap and head+tail cut keep it bounded. Judge-visible: better send-back reasons in the log. Complexity: low.

**S0 Timings.** Correctness: none. Cost: slightly bigger log; `slowCommands` must not leak secrets (commands are truncated and go through the existing redaction). Value: stops us optimising the wrong 10 minutes.

**S5 Parallel leftovers.** Correctness: same checks, same reasons, same order in the result. Worse: CPU/RAM contention on Docker Desktop can cause timeouts, which are reported as infra (never as pass) and then retried, which can cost more than it saves; `courtParallel: 1` restores serial. Wasted staticcheck when tests fail. Complexity: medium and it overlaps with the Sonar-in-parallel work in courtLoop, so it must land after it.

**S4 Resume on send-back.** Correctness: the same Court verdicts judge the result either way. Worse: a long session can stick to a wrong approach or carry stale context; resumed runs are longer, and long runs are where the stream drops happened. Hence default off, and a night's A/B (minutes per send-back and pass rate) before turning it on. Judge-visible: neutral.

**S6 Pipelining.** Correctness: same per-flag steps; isolation by worktree. Worse: Grafana is large, each worktree is gigabytes; two flags in flight use the Pro usage limit faster in wall time (the pacer still serialises Tirion calls); Omega resume has to work per flag (tests listed). Highest complexity and the only item that can destabilise the run; skip it if the clock is tight.

**B Bind mount.** No code. If the script shows a large gap, the follow-up is a warm in-volume copy of the repo for Court (`git fetch` into it, run checks there). That adds a sync step to keep correct, so decide after seeing numbers.

## Already in place (nothing to do)

- Scout already ranks flags by fewest files first, then oldest (`scout.ts`), and holds large flags without running any baseline.
- Test Medic already runs only when the behaviour check fails; there is no unconditional call to skip.
- Send-back reasons need no Tirion call (see above).
- Sonar polling is every 20 s, fine. Parallel Sonar is being built elsewhere.
- Scout baselines run only for flags it considers, but each runs full `-v` tests per unit; the same units are re-run by Court on the branch, which is needed (it is the "before and after" proof).

## Rejected because they cost quality

- **One send-back before hold** or **hold early when the same failure repeats**: fewer flags would reach "ready"; a second attempt does recover flags.
- **Build only touched packages in Court**: could pass a change that breaks another package.
- **Cheaper model or lower effort for Test Medic or Surgeon, or removing the Surgeon's own build step from its prompt**: more wrong edits and more send-backs, and the Surgeon's self-build is its fast feedback. Measure with S0 before touching it.
- **Skipping leftovers, flagGone or the pull-the-plug test, shortening the Sonar wait**: never.
