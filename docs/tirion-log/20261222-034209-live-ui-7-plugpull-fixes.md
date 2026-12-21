# Tirion call: live-ui-7-plugpull-fixes
- time: 2026-12-22T03:42:09.5933160+05:30
- finished: 2026-12-22T03:43:01.7309403+05:30
- session_id: sess_978940a19b4983cd
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 227652

## Prompt
Task LV7 for Sundown (Node >=22.18 ESM TS, node:test). Rules: edit ONLY src/watch/page.html, src/cli/watch.ts and src/cli/watch.test.ts (append tests only, never edit an existing test). Do not touch run code, state.ts, or any other test; no commit; no new deps; no `any`. NOTE: the shell tool does not work for you; do NOT try to run commands; the caller runs the tests afterwards. Read the three files first. The page is view-only (one GET to /api/state), textContent-only; keep all existing behaviour.

Three fixes found while watching a real plug-pull:

1. Story while the worker is down. In page.html, when the response has `view.workerDown === true` and the run is live, the "Right now" card must NOT show s.story.text (it says "Surgeon is rewriting ..." while nothing is running). Show instead: `The worker is down and restarting` plus, when view.restart has numbers, ` (attempt N, restart in M s)` computed the same way the warning banner already computes it. When the worker is back (workerDown false) the normal s.story.text returns. Not shown dimmed.

2. Crash card while still down. In page.html, for a crash episode with backAt === null show ONLY the "went down" cell and the amber "still down" cell. Do not render the "finished steps repeated", "interrupted steps redone" or "steps skipped" cells at all for that episode (they cannot be known until it resumes), and no "N s later". Episodes that have a backAt render exactly as now.

3. The "View reset at <time> Â· Show all" hint must show only when the reset actually hides something. In src/cli/watch.ts add an optional boolean `hiddenByReset` to WatchView. It is set ONLY when the request had a valid ?since= (omit the key entirely otherwise, so existing tests that compare the view object stay unchanged), true when pickRun(runsDir, wanted) with no since would return a run id different from the run served with since (including when with-since finds no run but without-since finds one), false otherwise. Compute it in api() without side effects on the cached tail (pickRun is pure; do not call current() twice). It must also be present on the empty view (`{view:{...EMPTY_VIEW, hiddenByReset}, empty:true}`) when since was given. In page.html show the hint only when resetAt is set AND v.hiddenByReset === true; otherwise keep it hidden (the stored resetAt and the Reset view button stay as they are, and the ?since= keeps being sent). Older servers without the field show no hint.
   Tests to append in src/cli/watch.test.ts, following how existing tests build a runs dir and call the server with liveView: true: (a) no ?since= -> view has no hiddenByReset key; (b) ?since= later than the only run's start -> empty:true and view.hiddenByReset === true; (c) ?since= earlier than the run's start -> hiddenByReset === false and the run is served.

Also confirm (no change unless needed) that page.html shows no progress bar and no "of 6h" text anywhere. Reply with files changed and judgment calls only.


## Reply
I made all three fixes but ran no tests, as you asked. **One existing test should now fail**, going by reading the code.

**Conflict to resolve:** the test `liveView: reset (?since=) leaves every file untouched…` (around line 309 of `watch.test.ts`) sends a valid `?since=` that hides `run-one-1`. It then `deepEqual`s the empty view with no `hiddenByReset` key. Your fix 3 requires `hiddenByReset: true` in exactly that case, so both can't hold. I followed the fix and didn't edit the test. The likely update is to add `hiddenByReset: true` to its expected `view`.

**Files changed**
- `src/watch/page.html`: fixes 1–3.
- `src/cli/watch.ts`: added `hiddenByReset` to `WatchView` and `api()`.
- `src/cli/watch.test.ts`: appended your tests (a), (b) and (c).

**Judgment calls**
- For an episode that's still down, I also hide the "Repeated: …" line under the cells, since it can't be known yet either.
- The warning banner and the "Right now" card now share one helper for the "attempt N, restart in M s" text.
- `hiddenByReset` compares against the run actually served. It calls the read-only `pickRun` a second time and leaves the cached tail alone.

I found no progress bar or "of 6h" text in `page.html`.
