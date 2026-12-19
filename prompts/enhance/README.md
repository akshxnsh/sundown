# Enhancement prompts (review 3)

See `docs/review/review-3-enhancements.md` for the ranking and the run order. Same recipe as `prompts/next/README.md`:

```
cat prompts/next/COMMON.txt prompts/enhance/e4a-log-chain.txt > prompts/e4a.txt
powershell -File scripts\tirion-run.ps1 -Task e4a -PromptFile prompts\e4a.txt
```

Log prompt and reply in `docs/tirion-log/` (the script does it), run the done check, commit with the prompt id.

E2 was rescoped on Dec 19: `e2a-preflight` (the 30-second checks at run start, exit 2 on failure) and `e2b-supervisor` (Node supervisor that resumes a dead run, max 5 restarts an hour). The first draft of both (a long doctor and a supervisor with max-hours flags) is superseded.
