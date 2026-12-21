# Tirion call: live-ui-23-hide-scrollbars
- time: 2026-12-22T04:46:07.6683375+05:30
- finished: 2026-12-22T04:46:55.4191192+05:30
- session_id: sess_20f10f15367cfdd5
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 51766

## Prompt
Task LV23 for Sundown. Rules: edit ONLY src/watch/page.html. No commit. Do NOT run commands.
On Edge/Chrome (Windows) the page shows thick light scroll bars: one on the page itself and one on the sticky left rail (aside, overflow:auto). Hide ALL scroll bars on the page, including inside the panels (.panel, .why) and the rail, but keep scrolling fully working (wheel, touchpad, touch, keyboard, PageDown/space, and scrolling by dragging is not needed). Do not change any overflow value. Add near the top of the <style>: `* { scrollbar-width:none; }` and `*::-webkit-scrollbar { display:none; width:0; height:0; }` and `html, body { -ms-overflow-style:none; }`. Nothing else changes. Reply with the file changed only.


## Reply
Changed file: `src/watch/page.html`
