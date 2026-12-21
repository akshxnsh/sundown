# Tirion call: live-ui-19-list-not-dimmed
- time: 2026-12-22T04:12:05.0436619+05:30
- finished: 2026-12-22T04:12:30.9486123+05:30
- session_id: sess_8a9f459f38502924
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 51143

## Prompt
Task LV19 for Sundown (Node >=22.18 ESM TS). Rules: edit ONLY src/watch/page.html. No other file; no commit. Do NOT run commands. Edit files only.
When the page is idle/finished (main.stale), the CSS rule `main.stale #where, ... #list { opacity:.6; filter:grayscale(1); }` also dims and greys the flags list, so a finished night's ready flag looks dull. Remove #list from that rule (keep #where, #story, #crew, #sendBack dimmed). Nothing else changes. Reply with the file changed only.


## Reply
`src/watch/page.html`
