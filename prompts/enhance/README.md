# Enhancement prompts (review 3)

See `docs/review/review-3-enhancements.md` for the ranking and the run order. Same recipe as `prompts/next/README.md`:

```
cat prompts/next/COMMON.txt prompts/enhance/e4a-log-chain.txt > prompts/e4a.txt
tirion --prompt @prompts/e4a.txt --prompt-permission-mode fail-on-ask --cd .
```

Log prompt and reply in `docs/tirion-log/`, run the done check, commit with the prompt id.
