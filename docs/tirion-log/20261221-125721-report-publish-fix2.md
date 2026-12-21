# Tirion call: report-publish-fix2
- time: 2026-12-21T12:57:21.3838852+05:30
- finished: 2026-12-21T12:59:42.5281111+05:30
- session_id: sess_a4962e1a31a5a555
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 123957

## Prompt
Work in the Sundown repo root. Node 22 TypeScript, no new dependencies, no suppression comments, no PATH spawns, never push or merge. Read ONLY src/cli/publish.ts and src/cli/publish.test.ts.
One test fails: "an existing branch whose fetch fails exits 1 and pushes nothing" (src/cli/publish.test.ts:199) asserts no `git worktree` call happened, but the code already added a temporary worktree before the fetch failed. Fix the CODE, not the test: when the pages branch exists, run ls-remote and the fetch BEFORE creating the temporary worktree, so a failed fetch leaves nothing behind; and whenever a worktree was created, it is removed in a finally path even on errors. Keep every other test green.
Done check: `node --test "src/**/*.test.ts"`. Reply with pass count and changed files only.


## Reply
480 tests pass and 0 fail. I only ran the suite after the fix.

The one changed file is `src/cli/publish.ts`. In `publishToPages`, the `ls-remote` check and the fetch now run before the temporary directory is created. A failed fetch therefore throws before any worktree exists. The `try/finally` cleanup still covers everything after that point.

The sandbox spawner failed to start, so I ran the test command unsandboxed (escalated), and the auto-reviewer approved it.

The unpiped `node --test "src/**/*.test.ts"` run exited 0 with 480 tests passing and 0 failing. It had no cancelled or skipped tests.

The one changed file is `src/cli/publish.ts`.
