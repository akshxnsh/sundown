# Tirion call: omega-memory-lessons
- time: 2026-12-20T11:57:03.2291481+05:30
- finished: 2026-12-20T12:01:38.7247860+05:30
- session_id: sess_339418e1b03aeeb4
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 430274

## Prompt
Task: move the crew's cross-flag lessons from the custom lessons.jsonl onto Omega Memory, and make them repo-aware and persistent across nights.

Files you may touch: src/crew/lessons.ts, src/crew/lessons.test.ts, src/cli/run.ts (+ src/cli/run.test.ts only if needed), src/agents/courtLoop.ts, src/editor/facts.ts, src/editor/facts.test.ts. Nothing else (no README, no .gitignore, no package.json).

Use this API (verified): `import { SqliteMemoryStore, createMemoryRecord } from "@future-agi/omega-core"`.
- `const store = await SqliteMemoryStore.open(join(dir, "lessons.sqlite"))`, `store.put(createMemoryRecord({ scope: "workspace", workspaceId: "sundown", content: text, tags: [...], importance: 0.6 }))`, `store.list("workspace")` (records have content, tags, createdAt), `store.close()`.
- Do NOT use FileMemoryStore: it needs symlinks and fails with EPERM on Windows.
- Types: node_modules/@future-agi/omega-memory/dist/stores/memory.d.ts.

Acceptance criteria:
1. src/crew/lessons.ts keeps Lesson, LESSON_MAX_CHARS, appendLesson, loadLessons and all current rules: redaction, safeFlagName, CHECK_RE, 200-char cap, a duplicate (same scope tag + check + text) is dropped, newest `max` distinct texts oldest-first, lessons by `excludeFlag` of the same repo are never returned, a missing dir gives []. Storage is the Omega store at <dir>/lessons.sqlite; delete the jsonl code. Open the store per call and always close it (try/finally).
2. Each lesson is tagged with its scope: `repo:<owner/name>` (tags: ["lesson", check, "flag:<flag>", "repo:<owner/name>"]) or `general` (tag "general" instead of the repo tag). Add an optional `repo` to Lesson/appendLesson and a `repo` argument to loadLessons. A lesson is `general` when its check is "sonar" (Sonar rule lessons apply anywhere); every other lesson is tagged with its repo. loadLessons(dir, repo, max, excludeFlag) returns only that repo's lessons plus the general ones. Validate the repo string with a strict owner/name regex.
3. Lessons persist across nights: the store lives in a stable dir shared by all runs, `<runsRoot>/memory` (not the per-run crew dir). Pass that dir from the run env into realDeps as a new option (e.g. `memoryDir`) and use it for both reading and writing. The same repo's lessons written in one run are read in a later run with a different runId (test it).
4. appendLesson and loadLessons become async. Update every caller: run.ts lessonsFor/onLesson (they know o.repo), and courtLoop `onLesson` may return void or a Promise, is awaited, and a failing lesson write is swallowed (never fails a flag).
5. Tests: persistence after reopening the store; repo A's lesson is not returned for repo B but a general lesson is; a lesson from flag A reaches flag B's Surgeon prompt and never flag A's own; across two different runIds; the existing lessons tests still pass, adapted to async and never loosened.
6. Morning Report data: when a lesson is actually written, run.ts logs a `lesson_written` event for that flag (same log.write style as lessons_used); src/editor/facts.ts counts them into a new numeric night-facts field `lessonsLearned` beside lessonsUsed, with a test. Do not change report.ts or the dashboard.
7. `npm test` passes with GOCACHE=.gocache-tmp and no test is skipped. Also run `node --test scripts/night.test.mjs`.

Reply with the pass count and the list of changed files only.


## Reply
Now wiring run.ts.
