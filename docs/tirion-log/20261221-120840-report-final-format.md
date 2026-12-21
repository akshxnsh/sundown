# Tirion call: report-final-format
- time: 2026-12-21T12:08:40.8967703+05:30
- finished: 2026-12-21T12:19:30.6787040+05:30
- session_id: sess_9af0f5efc8ee881a
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 1720454

## Prompt
Work in the Sundown repo root. TypeScript run directly by Node 22, no new dependencies, tests with node:test next to the source, no suppression comments, validate paths with src/validate.ts, never push or merge. Do not edit src/editor/*. Read ONLY src/report/*.ts, src/report/report-template.html, src/cli/report.ts and their tests (the current Morning Report draft), plus the two design images docs/drafts/final-format-desktop.png and docs/drafts/final-format-phone.png if you can open images (the text below describes them in full anyway). Sonar rules to respect from the start: every <th> has scope, no regex with super-linear backtracking, no nested ternaries, small functions.

TASK: rework the Morning Report to the FINAL format below. It is a fixed, reusable HTML template filled after every Sundown night. NO sample text, NO mockup banner, NO dashed "fill" boxes: every flag-, repo- and night-specific value is a placeholder filled from night.json (built from the run log). Fixed wording stays in the template; empty sections show a fixed line. Keep the engine rules: {{path}} always HTML-escaped, `<!--each list-->...<!--/each-->` (nesting allowed, `{{item.x}}` / for a nested list the inner item), `<!--empty list-->fixed line<!--/empty-->`; add `<!--if path-->...<!--/if-->` (truthy) if you need it. Class names and widths come from code, never from log text. Only https links become links. Inline CSS only, no JS, no external requests, light theme, one dark text colour, green/amber/red status colours only, system sans + system mono font stacks, phone-readable (<=600px layout described below), printable.

LAYOUT, top to bottom:
1. Header: h1 "Sundown Morning Report". Subtitle: "Night of {{date long, e.g. 19 Dec 2026}} Â· repo {{names}} Â· run time {{duration}}, {{unattended or interruptions text}}". Any number of repos: "repo a" for one, "repos a, b, c" for several, "no repo recorded" for none. "unattended" when 0 interruptions, else "{{n}} interruptions, recovered automatically". Then a summary strip of bold number + label separated by thin vertical rules: "{{n}} flags worked | {{n}} PR ready (PRs ready when n>1) | {{n}} held | {{n}} skipped | {{n}} interruptions" (singular/plural by code). A thick dark rule under the header.
2. Section "FLAGS AT A GLANCE" (small uppercase grey heading): table columns # | Flag (monospace) | Status (pill: "PR ready" green, "Held" amber, "Failed" red) | PR ("#7" linked to the PR, or "none") | Your next step. Repeats one row per worked flag. Empty: "No flags were worked tonight." On phone the PR column is hidden and the next step moves under the flag name; Status stays.
3. Section "CLEANUP LEDGER": one card per worked flag (repeat), with a thick left border in the status colour. Card header on a light grey band: small grey line "FLAG {{i}} OF {{n}} Â· {{repo}}", large monospace flag name, then the status pill and a one-line summary ("Pull request #7 is open for review. Nothing was merged." / "No pull request opened. {{hold summary}}" / failed equivalent). Below it a list of label/value rows separated by thin lines (label column left, value right; on phone label above value). Rows are a repeating list built by code per outcome, each row = label + value made of typed parts (plain, bold-green "ok", bold-amber "warn", bold-red "bad", monospace, grey note, bullet list items, chip link "log â†—" or "log L123" pointing to the raw log with #L<line>):
   READY flag rows: Pull request ("#7" + log chip); Change ("34 lines removed across 8 files"); Tests ("Passed" green, or "Failed" red, or "Not recorded"); Court review ("Approved on the first attempt, no send-backs" / "Approved after N send-backs"); SonarQube ("Quality gate passed" green + ", N new issues"; "Quality gate failed" red; "Not recorded"); Flag details ("Age {{days}} days Â· owner {{team}} Â· defined at {{file:line}}" + log chip; each missing part says "not recorded", all parsed from the scout queue_entry evidence strings like "age 817 days", "owner identityAccessTeam", "pkg/.../registry.go:1393"); Time worked ("{{HH:MM}} to {{HH:MM}} UTC, {{duration}}"); Your next step (bold, shaded row: "Review and merge PR #7").
   HELD flag rows: Pull request ("None opened"); Why it was held (amber key phrase + plain rest, e.g. "OAuth login redirect tests fail" + " when the flag is removed." â€” the key phrase is built deterministically: first failing test name's top-level part split on capitals/underscores into words + "tests fail"; for other hold reasons use a fixed mapping table in code with the raw reason as fallback); Failing tests ("As recorded in the log:", bullet list in monospace of each test name from the log without the "(touched units)" suffix, and, when the log text ends cut off mid-token or with a trailing fragment, drop the fragment and add the grey note "The log cut this list short, so more tests may have failed."); What was tried ("Surgeon sent 3 prompts to Tirion. Test Medic ran. Tests still failed." â€” counts from the log, wording fixed); Court review ("Held, no send-backs" / "Held after N send-backs"); Flag details (as above); Time worked; Your next step (bold shaded: "Decide: keep the flag, or fix the tests by hand and let Sundown retry"; for non-test holds "Decide: keep the flag, or fix the cause by hand and let Sundown retry"). FAILED flags: same as held with status Failed and next step "Read the log, then decide whether to retry".
   Each card has id="flag-<slug>"; the Slack text links to it.
4. Section "RUN TIMELINE": a bordered box. Top: axis labels at 0 min and every 10 min (ticks computed by code from the run length, scaled to fit 4-5 labels). Then one lane per worked flag: left label "{{i}} Â· {{flag}}" (ellipsised when long), then a track (light grey) with a coloured bar positioned by left% and width% from the flag's real start/end within the run, bar text "PR ready"/"Held"/"Failed". On phone the label sits above its track. Extra lanes appear only when they exist: "Interrupted â†’ resumed" (hatched red) for each crash gap, "Rate-limit wait" (grey) for each limit_pause, repo-switch markers (blue tick with the repo name). Below: one note line: "No interruptions and no rate-limit waits this night." when none, otherwise "{{n}} interruptions and {{n}} rate-limit waits ({{total}})." followed by "Clock times: {{first HH:MM}} to {{last HH:MM}} UTC." Empty (no flags): "No flags to show on the timeline."
5. Section "RUN DETAILS": two-column grid of label/value pairs, one list in this interleaved order so it reads correctly on phone as one column: Flags queued, Left in queue, Tirion calls, Court send-backs, Interruptions, Rate-limit pauses ("0 (0s)"), Cost ("Not tracked" when the log has none, else $x.xx), Why the run ended (from the night_end event mapped to plain words: repos_exhausted "Every repo on the list was scanned", end_time "The end time arrived", budget "The budget cap was reached"; no event: "Not recorded").
6. Section "SKIPPED BY SCOUT ({{n}})": table Count | Reason, one row per distinct skip reason, biggest count first. Plain-English mapping in code: "baseline not usable: no read site in this repo" -> "No code in this repo reads the flag, so there is no test to check the removal against"; "flag name not supported (namespaced or unusual)" -> "Flag name format not supported yet (namespaced or unusual)"; "pull request already open" -> "A pull request for the flag is already open"; unknown reasons show the raw text. Empty: "Scout skipped no flags tonight." (heading shows (0)). The skipped flag names stay in night.json only.
7. Footer (thin rule above): "Raw log: {{file}}   Config: {{file}}   Version: {{git commit or "not recorded"}}" and the fixed line "Every figure comes from the run log. Log links open the line it came from."

night.json: restructure freely to serve the template (keep it plain JSON, derived only from the log, null where the log has no value). Keep `skipped[]` with reasons and flags. buildNightJson must take the git commit via meta (CLI reads `git rev-parse --short HEAD` through an injectable function, "not recorded" if unavailable). The CLI keeps writing night.json, index.html, slack.txt and runs/index.html; slack text keeps the same content but links held flags to `<reportUrl>#flag-<slug>` and ready PRs to their URL; it must never send anything. Update the nights index page to the same look.

Tests: engine (nesting, empty, if, escape, unknown placeholder throws); buildNightJson with ready + held + crash resume + rate-limit wait + two repos + zero-flag night + missing data; rendered HTML for the trial-night-13-like synthetic log contains no "Mockup", no "dashed", no "{{"; zero-flag night shows every fixed empty line; one repo vs three repos header; slack text; CLI end-to-end into a temp dir; template has no "http://", "<script" or external src/href.
Done check: `node --test "src/**/*.test.ts"` (all must pass), then regenerate the sample: `node src/cli/report.ts --log runs/2026-12-19/trial-night-13.jsonl --out runs/2026-12-19` and read runs/2026-12-19/index.html to confirm the figures match: 2 flags worked, 1 PR ready, 1 held, 40 skipped, 0 interruptions, 32m 9s, PR #7 with 34 lines across 8 files, held flag useSessionStorageForRedirection (age 817 days, owner identityAccessTeam, pkg/services/featuremgmt/registry.go:1393, log L123), skip reasons 17/17/6. Reply with pass count and changed files only.


## Reply
453 of 453 tests pass with `node --test "src/**/*.test.ts"`.

I regenerated the sample, and `runs/2026-12-19/index.html` matches the expected figures:
- 2 flags worked, 1 PR ready, 1 held, 40 skipped, 0 interruptions, 32m 9s.
- PR #7 with 34 lines removed across 8 files.
- The held flag `useSessionStorageForRedirection`: age 817 days, owner identityAccessTeam, `pkg/services/featuremgmt/registry.go:1393`, with the "Why it was held" row linking to log L123.
- Skip reasons 17/17/6.

One call to flag: "Surgeon sent N prompts" counts only Surgeon's Tirion calls, so it reads 2 for the held flag. Your brief's example said 3, which would only come out if Test Medic's call were counted too.

Changed files:
- `src/report/nightJson.ts`
- `src/report/view.ts` (new)
- `src/report/render.ts`
- `src/report/report-template.html`
- `src/report/testLog.ts` (new)
- `src/report/nightJson.test.ts`
- `src/report/render.test.ts`
- `src/cli/report.ts`
- `src/cli/report.test.ts`
- Regenerated: `runs/2026-12-19/{night.json,index.html,slack.txt}` and `runs/index.html`

The standalone run of `node --test "src/**/*.test.ts"` exited 0. It reported 453 tests, 453 passed and 0 failed.

I also ran `node src/cli/report.ts --log runs/2026-12-19/trial-night-13.jsonl --out runs/2026-12-19` in the earlier combined call. It printed `ok: true`, and I read the figures from the regenerated `runs/2026-12-19/index.html`. I didn't re-run it on its own.
