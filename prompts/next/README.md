# Next Tirion prompts (T10, T12, T13, T18, T19)

Ready-to-run prompts for the PC build. Each is small (one file or function plus its test, under about 10 minutes of Tirion work) with a test command as its done check. Claude writes no source code; Tirion does.

## How to run one

```
cat prompts/next/COMMON.txt prompts/next/t10a.txt > prompts/t10a.txt
tirion --prompt @prompts/t10a.txt --prompt-permission-mode fail-on-ask --cd .
```

(or `scripts/tirion-run.ps1` on Windows with the combined file). Log the prompt and reply in `docs/tirion-log/`. After each prompt: run its done check, commit locally with the task id, then go on. If Tirion's stream drops, `tirion --resume <session_id>` with a one-line "continue", then verify by tests, not by its text.

## Run order

| Order | Prompt | Task | Depends on | Done check |
| --- | --- | --- | --- | --- |
| 1 | t12a | T12 Court check 4, leftovers | existing court.ts | `node --test src/agents/court-leftovers.test.ts` |
| 2 | t10a | T10 Scout, discovery | targets config | `node --test src/scout/discover.test.ts` |
| 3 | t10b | T10 Scout, baseline tests | t10a types | `node --test src/scout/baseline.test.ts` |
| 4 | t10c | T10 Scout, decision and model call | t10a | `node --test src/scout/decide.test.ts` |
| 5 | t10d | T10 Scout, queue and CLI | t10a to t10c | `npm test` |
| 6 | t12b | T12 send-back reason | t10c (`tirionAskModel`) | `node --test src/agents/reason.test.ts` |
| 7 | t12c | T12 send-back loop (max 2 retries) | t12a, t12b | `node --test src/agents/courtLoop.test.ts` |
| 8 | t13a | T13 Omega run store | by hand first: `npm i @future-agi/omega-core` (needs Akshansh's OK) | `node --test src/crew/omega.test.ts` |
| 9 | t13b | T13 steps, time limits, budget | t13a, t12c | `node --test src/crew/steps.test.ts` |
| 10 | t13c | T13 crew and run CLI, kill/resume x3 | t13b, t10d | `node --test src/crew/crew.test.ts` |
| 11 | t18a | T18 facts from the log | t13c log shape | `node --test src/editor/facts.test.ts` |
| 12 | t18b | T18 Markdown and claim check | t18a | `node --test src/editor/report.test.ts` |
| 13 | t18c | T18 dashboard and CLI | t18b | `node --test src/editor/dashboard.test.ts` |
| 14 | t19a | T19 plug test script | t13c | `node scripts/plug-test.mjs` prints PASS |
| 15 | t19b | T19 Dockerfile and Makefile | t19a, t18c | `make plug-test` |

Parallel option: t12a, t12b (after t10c) and the t18 chain (after t13c's log shape is fixed) can go on a second thread.

## Notes

- t10d changes `Repo` in `src/types.ts` to a plain string, since targets are now Grafana and Mattermost.
- t13a: the plan's Omega names (`DurableRunController`, `FileDurableRunStore`, `DurableRunWorker`) are unchecked; the prompt tells Tirion to inspect the installed exports and fall back to the proven spike pattern. Record the choice in `docs/decisions.md`.
- `docker build` in t19b can only be confirmed on the PC with Docker. Check it in a clean container before M4 closes.
- Model calls (Scout issue reading, send-back reasons, report prose) go through headless Tirion on the Pro plan, read-only, with strict output checks and a deterministic fallback.

## Round 2 (crew review, Dec 19)

See `docs/review/review-2-crew.md`. Prompts `r1-limit-detect`, `r2a-sonar-code`, `r2b-sonar-docker`, `r2c-sonar-taint`, `r3a-held-durable`, `r3b-court-resume`, `r4-pr-final`, `r5-scout`, `r6a-flag-gone`, `r6b-test-integrity`, `r7-testmedic`, `r8-lessons`, `r9-editor-handoffs`. Same run recipe as above (`cat COMMON.txt rN-*.txt`). Order: r1, r3a, r3b, r2a, r2b, r2c, r4, r6a, r5, r7, r6b, r9, r8.
