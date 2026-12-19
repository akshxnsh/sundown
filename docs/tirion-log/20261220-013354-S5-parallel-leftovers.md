# Tirion call: S5-parallel-leftovers
- time: 2026-12-20T01:33:54.7455990+05:30
- finished: 2026-12-20T01:42:31.3951979+05:30
- session_id: sess_ba192ffeb9f47faf
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 908716

## Prompt
Work in the Sundown repo root. Conventions (read src/agents/surgeon.ts and src/agents/court.ts first for style): TypeScript run directly by Node 22 (imports end in .ts), no new dependencies unless this prompt says so, tests with node:test next to the source as <name>.test.ts, no suppression comments, validate every path, ref and id with src/validate.ts, resolve binaries through src/tools/bins.ts, write run events with the log object passed in (src/log.ts, LogEvent in src/types.ts), never print secrets, never push or merge. Language-specific rules stay behind TargetAdapter (src/targets/adapter.ts); do not hard-code Go or TypeScript behaviour in core code. Tests must be hermetic: inject fake runners, fake Tirion (src/tools/fake-tirion.mjs) and temp git repos; no network, no Docker, no real model calls. Run `npm test` until it passes (Go is at C:\Program Files\Go\bin on the PC). Reply with the test summary and the list of changed files only.

TASK:

FIRST (small fix to S2, src/agents/court.ts line ~346 and src/agents/checkMemo.ts): the build pass is carried across a Test Medic commit when adapter.buildCoversTests is false. Make that safe: carry it forward only when `git diff --name-only <treeBefore> <treeAfter>` (via src/tools/git.ts, validated) lists files that ALL satisfy adapter.isTestFile; any non-test file in the diff, or a failure to read the diff, means no carry-forward and the build re-runs. Add a test for each case. Then do S5 below.

S5. Run Court's leftovers check (staticcheck for Go, plus its base-worktree comparison) at the same time as the behaviour tests, instead of after them. The Sonar-in-parallel change and the S2 fail-fast change are already in courtLoop.ts: read src/agents/courtLoop.ts, src/agents/court.ts and the realDeps checks in src/cli/run.ts first and build on them.
1) After boundaries, flagGone(nonTest) and build pass, start behaviour and leftovers together with Promise.all (leftovers still depends on build and is skipped, not passed, if build failed, exactly as S2 defines). Both results are reported together: a failure in either produces the same Check objects and the same send-back reason, in the same order (behaviour before leftovers), so the Surgeon sees both problems in one round. Test Medic still runs on a behaviour failure, and leftovers is then re-run on the new tree (use the S2 memo: a leftovers pass on an unchanged tree is reused, never one from before files changed).
2) Cap concurrency with a per-target option `courtParallel` in the targets config (default 2, 1 restores fully serial, validate it as an integer from 1 to 4 in src/targets/config.ts). Docker Desktop has limited CPU and memory: a timeout caused by contention must be reported as infra, never as a pass, and an infra leftovers or behaviour result is retried alone.
3) Cache the base-side staticcheck findings per (baseSha, unit set) in memory so a send-back round and later flags sharing units do not re-run the base worktree.
Tests with fake runners: parallel and serial give identical Check arrays for the same fake outputs; courtParallel 1 never overlaps (a fake runner tracks concurrency); both failures are reported together in behaviour-then-leftovers order; a contention timeout is infra and never a pass; the base cache is used once per key.
Done check: `node --test src/agents/courtLoop.test.ts src/agents/courtLoopParallel.test.ts src/agents/court-leftovers.test.ts src/targets/config.test.ts` then `npm test`.


## Reply
Now the full suite.

Go build-cache access denied: the known workaround from memory.
