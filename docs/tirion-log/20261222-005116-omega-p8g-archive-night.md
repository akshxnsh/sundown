# Tirion call: omega-p8g-archive-night
- time: 2026-12-22T00:51:16.2219333+05:30
- finished: 2026-12-22T00:55:32.2636520+05:30
- session_id: sess_8b6cd48e45233e35
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 369658

## Prompt
Task P8g for Sundown (Node >=22.18 ESM, node:test, no new dependencies, Windows-safe: node:path, execFile/spawn with argument arrays, no shell:true, no any). scripts/night.mjs now publishes the Morning Report after a normal finish (publishStep, option `publish`, flag --no-publish). Add the same kind of step that archives the night's log into the repo, because the hackathon needs the official run log committed in the repo, and `.gitignore` ignores runs/* except runs/official-*/.

Create scripts/archiveNight.mjs exporting `async function archiveNight({ cwd, runId, date, files, git })` and wire it into scripts/night.mjs. Behaviour of archiveNight: in a temporary detached git worktree (created under os.tmpdir() with `git worktree add --detach -- <tmp> origin/main` after `git fetch origin main`; always removed afterwards with `git worktree remove --force` and `git worktree prune`, even on failure; the user's working tree, current branch and index are never touched), copy each existing file in `files` (absolute paths: the run's <id>.jsonl, <id>.supervisor.log, night.json, index.html, log.html under runs/<date>/; skip missing ones) into <worktree>/runs/official-<date>/ , `git add -- runs/official-<date>`, commit with `git -c user.name=Sundown -c user.email=noreply@users.noreply.github.com commit -m "Official night <date>: run log (<runId>)"`, and push to the branch `official/<runId>` only: `git push origin HEAD:refs/heads/official/<runId>`. Validate before running anything: runId matches /^[\w.-]+$/ and date matches /^\d{4}-\d{2}-\d{2}$/; refuse any branch that is not official/<runId> (never main or master). Return { ok, branch } or { ok:false, reason } and never throw. `git` is an injectable function (args, cwd) => Promise<{code, stdout, stderr}> defaulting to execFile of the repo's git binary (import { GIT_BIN } from "../src/tools/bins.ts").

Wiring in night.mjs: an `archiveStep` next to publishStep, guarded by exactly the same conditions (reason "finished", finished(), no night_end reason error/stopped), run AFTER publishStep so the report files exist (publish.ts generates runs/<date>/night.json, index.html, log.html), with a 5 minute timeout, never throwing or changing the exit code, logging via say() and emit("supervisor_archive", { ok, branch | reason }). The date is the run log folder name (meta.logPath's first path segment). Injectable via supervise option `archive` (true = real, function = fake like `publish`; absent = off); main() passes archive: true unless `--no-archive` or `--no-publish` is among night.mjs's own args; mention `[--no-archive]` in both usage strings and the header comment. Keep functions small, no duplicated blocks (reuse tee/say/emit and the helpers already in the file).

Tests, appended only (never edit existing tests): scripts/archiveNight.test.mjs with a fake `git` recording calls: (a) the sequence fetch, worktree add --detach, add, commit, push HEAD:refs/heads/official/<runId>, worktree remove; (b) a runId like "../x" or a bad date is refused with no git call; (c) a failing push still removes the worktree and returns ok:false without throwing; (d) missing files are skipped. In scripts/night.test.mjs append: archive is called once after publish on a normal finish, not called with --no-archive/archive absent, not called after a STOP, and a throwing archive leaves the exit code 0. Existing tests must pass unchanged. If your shell does not start in the sandbox, run checks through the escalated route. Run node --test scripts/night.test.mjs scripts/archiveNight.test.mjs then npm test. No git commit. Reply with files changed and totals.


## Reply
Wiring is in. Next I'm writing the tests.

Shell didn't start in the sandbox; rerunning via the escalated route.

The first shell call failed before it ran, so the night.test.mjs append never happened. I'll append now.
