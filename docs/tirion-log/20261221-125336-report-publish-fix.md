# Tirion call: report-publish-fix
- time: 2026-12-21T12:53:36.4777325+05:30
- finished: 2026-12-21T12:56:25.3571687+05:30
- session_id: sess_8099762e06f597e7
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 279456

## Prompt
Work in the Sundown repo root. Same rules as before: Node 22 TypeScript, no new dependencies, no suppression comments, no PATH spawns, never push or merge from tests. Read ONLY src/cli/publish.ts and src/cli/publish.test.ts.

Two fixes in the publish step:
1. A failed `git fetch` of the pages branch must NOT be treated as "branch missing". Decide existence with `git ls-remote --heads origin <branch>` (exit 0 + empty output = the branch does not exist yet -> orphan commit path; non-empty = exists -> fetch must succeed; any git error from ls-remote or from the fetch of an existing branch = stop with exit 1 and a clear one-line message, nothing pushed). Add tests: branch missing -> orphan path; ls-remote fails -> exit 1, no push; branch exists but fetch fails -> exit 1, no push.
2. Argument errors must exit 2 even when git cannot be resolved: parse and validate the arguments first, resolve git after.
Done check: `node --test "src/**/*.test.ts"`. Reply with pass count and changed files only.


## Reply
Sandbox spawn failure; retry without the pipe.

One test failed. I need 
