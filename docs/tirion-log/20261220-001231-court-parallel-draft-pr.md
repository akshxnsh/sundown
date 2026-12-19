# Tirion call: court-parallel-draft-pr
- time: 2026-12-20T00:12:31.8889010+05:30
- finished: 2026-12-20T00:15:39.0789777+05:30
- session_id: sess_e008da0a1880ee7f
- resumed_from: sess_e008da0a1880ee7f
- exit_code: 0
- estimated_usd_micros: 626306

## Prompt
Follow-up change on the same branch (approved by the project owner). Because Court now opens the PR before its checks finish, flags that end up held must not leave open PRs on the forks. Rule: the early PR is a DRAFT; a "ready" verdict marks it ready for review; a "held" verdict closes it with a comment giving the held reason (the labels stay on it).

Read first: src/tools/github.ts (openPullRequest, addLabels, commentOnPullRequest, allowlist guard `requireAllowed`, injectable `run`), src/cli/prReport.ts (reportToPullRequest, called from src/cli/run.ts `report`), src/cli/run.ts openPr wiring, src/scout (T10k: Scout holds flags that already have an open PR), existing tests for github.ts and prReport.ts.

Required:
1. github.ts: `openPullRequest` gets an optional `draft?: boolean`; when true and a NEW PR is created, pass `--draft` to `gh pr create`. An already-open PR that is reused is left as it is (never change its draft state when reusing). Add `markReady({repo, number})` using `gh pr ready <n> --repo <repo>`; if the PR is already ready (gh says so, or exits non-zero with an "already" message) treat it as success. Add `closePullRequest({repo, number, comment})` using `gh pr close <n> --repo <repo> --comment <text>` (pass the comment safely, via a temp body file or an argument, same style as the existing code; no shell). Both go through the same repo allowlist guard as the other methods. There must be NO merge method; add a test asserting the module exposes none.
2. run.ts: the early `openPr` in the court loop passes `draft: true`.
3. prReport.ts: update the header comment (it used to say "never closes"). After the existing body update, verdict comment and labels: if the outcome is "ready" call `markReady`; if "held", keep the existing `Held: <reason>` comment and `sundown-held` label, THEN call `closePullRequest` with a comment that gives the held reason (reasonForSurgeon, or a one-line summary of the failed checks if empty) and says Sundown closed it automatically and the branch is kept. Add both methods to the `github` Pick type. If markReady or closePullRequest throws, do not crash the report: record it through the existing warn / log mechanism and still return updated true. Labels must still be added before closing.
4. Check that closing does not break the T10k Scout rule (it skips flags that already have an OPEN PR): a closed held PR should not block the flag next night. Tell me in your reply what you found; change Scout only if a test shows a real problem.
5. src/cli/openpr.ts (the manual path) opens its PR only after checks, so leave it non-draft; mention in your reply that you left it.
Tests (fakes only, no gh, no network): draft flag adds --draft on create and not on reuse; markReady success and already-ready; closePullRequest passes the comment; allowlist refusal for both; no merge method exported; prReport ready -> markReady called, no close; held -> labels then comment then close, in that order, with the reason in the close comment; held with markReady/close throwing -> report still returns updated true and warns; non-held and no PR URL unchanged.
Run `npm test` until all pass (Go at C:\Program Files\Go\bin on PATH; set GOCACHE inside the workspace if you see Access denied). Do not edit docs/ or prompts/. No suppression comments. Reply with the test summary, changed files, answer to point 4, and anything you are unsure about.


## Reply
Early PRs are now drafts. A ready verdict marks the PR ready, and a held verdict closes it with a comment. `npm test` exited 0 with 321 tests, 321 pass, 0 fail, up from 316. I haven't run a typecheck, because `npx tsc` needs the network.

**Changed files**
- `src/tools/github.ts`
  - `openPullRequest` takes an optional `draft` and passes `--draft` only when it creates the PR. A reused PR is untouched.
  - New `markReady`: already-ready counts as success, whether `gh pr ready` exits 0 or reports "already".
  - New `closePullRequest`: passes the comment through `gh pr close --comment`, with no shell.
  - Both new methods go through the repo allowlist guard. There is no merge method.
- `src/cli/run.ts`
  - The early `openPr` passes `draft: true`.
  - The report deps get a `warn` that logs a `pr_report_warning` event.
- `src/cli/prReport.ts`
  - The header comment is updated.
  - Ready calls `markReady`.
  - Held keeps the `Held:` comment and the `sundown-held` label, then calls `closePullRequest` with the held reason. If the reason is empty, it uses a one-line summary of the failed checks. The close comment says Sundown closed the PR automatically and the branch is kept.
  - A failure in `markReady` or the close is warned about and the report still returns `updated: true`.
- `src/tools/github.test.ts` and `src/cli/prReport.test.ts`
  - New tests cover the cases you listed.
  - I changed two existing prReport call-order assertions to include the new `ready` and `close` steps.

**Point 4 (Scout):** There is no problem, so I didn't change Scout. It finds flags with open PRs through `listOpenSundownBranches`, which runs `gh pr list --state open`. A closed held PR drops out of that list, so the flag can be picked up again the next night.

**Unsure about**
- **Close failure:** If `closePullRequest` fails, the held PR stays open as a draft, and Scout would then skip that flag. The failure is only warned about in the log.
- **Reused PR on a re-run:** I left its draft state alone, as you asked. A PR that was already ready stays ready, and `markReady` is then a no-op.
- **`openpr.ts`:** I left it unchanged and non-draft, since it only opens its PR after the checks pass.

I re-ran `npm test` on its own and it exited 0. It gave 321 tests, 321 pass, 0 fail, the same as before. My earlier summary and the open points in it still stand. In particular, I haven't run a typecheck, because `npx tsc` needs the network.
