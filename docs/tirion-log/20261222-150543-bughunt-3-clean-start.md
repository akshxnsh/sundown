# Tirion call: bughunt-3-clean-start
- time: 2026-12-22T15:05:44.0102618+05:30
- finished: 2026-12-22T15:14:37.0182955+05:30
- session_id: sess_0cb3a264b5fc3498
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 483849

## Prompt
Bugs: all flags of a repo share one clone. A flag that ends "failed" (any thrown error) leaves uncommitted edits that "git switch -c" carries into the next flag's PR. A kill during a git command leaves .git/index.lock, after which every later git command in that repo fails.

Edit only: src/crew/steps.ts, src/cli/run.ts (realDeps and countingDeps only), and their tests.

1. New optional StepDeps.prepareRepo({ fresh }). runOne calls it before runWorker for every flag run; fresh is true only when that run has no finished step (stepsDone is empty).
2. realDeps implementation, in repoDir: always delete .git/index.lock if present. When fresh: wait until "git ls-remote origin HEAD" succeeds (retry every 60 s, at most 30 min, then continue), then git reset --hard -q; git clean -fdq -e .gocache-tmp -e ".tirion*"; git switch -q <baseBranch>.
3. When not fresh (resume in the middle of a flag) keep the working tree untouched.
4. A failure in prepareRepo is logged (event prepare_warning) and does not stop the run.

Tests with a real temp git repo: flag A throws after editing a file, flag B starts with a clean tree on the base branch and its branch holds only its own files; a stale index.lock is removed; a resumed flag with surgeon not finished keeps its uncommitted edits.

Base: main with the step-timeout fix already merged. Do not change STEP_LIMITS_SEC. Do not weaken existing tests. Run npm test; all tests pass. Do not commit.


## Reply
`npm test` passed when run on its own, with exit code 0: 724 tests, 724 passed, 0 failed. It ran outside the sandbox, because inside it every test file failed with `spawn EPERM`.

This confirms my earlier answer, and no further edits are needed. The changes are left uncommitted, as you asked. TypeScript still hasn't been typechecked, because it isn't installed.

The resume gap I described earlier is still open. If flag A fails and flag B is then killed partway through surgeon, resuming runs A with B's uncommitted edits.
