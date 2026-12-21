# Tirion call: live-ui-8-remove-crash-card
- time: 2026-12-22T03:43:13.8114505+05:30
- finished: 2026-12-22T03:43:48.5869372+05:30
- session_id: sess_5b5529cae9758acd
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 123970

## Prompt
Task LV8 for Sundown (Node >=22.18 ESM TS). Rules: edit ONLY src/watch/page.html. Do not touch any other file; no commit; no new deps. NOTE: the shell tool does not work for you; do NOT try to run commands. Edit files only.
The user says the whole "Crash proof" card looks cheap. Remove it completely from page.html: the section (crashBox / crash elements), its heading, its CSS, and all JS that renders it (every reference, so nothing throws on a missing element). Keep: the "crashes survived" figure in the totals strip, the "Worker down, restarting" banner, the story/"Right now" card (including the worker-down wording), the report bar, and everything else exactly as it is. The server still sends `crashes`; the page simply ignores it. Reply with the file changed only.


## Reply
Changed: `src/watch/page.html`
