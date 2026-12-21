# Tirion call: omega-p4-scout-graph
- time: 2026-12-21T21:31:50.7538548+05:30
- finished: 2026-12-21T21:39:37.8713457+05:30
- session_id: sess_cc1bc3c109bcf601
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 626747

## Prompt
Task P4 for Sundown (Node >=22.18 ESM, TypeScript via type stripping, node:test). Implement Phase 4 below, steps 4.1 to 4.4, in this order: (4.1) refactor src/scout/scout.ts into prepareScout/examineCandidate/ExamineContext exactly as specced, runScout calls them, behaviour unchanged, no existing test edited; (4.2) write src/scout/scoutGraph.test.ts FIRST using the same fakes the existing Scout tests use; (4.3) implement src/scout/scoutGraph.ts using the existing Omega worker in src/crew/omega.ts (runWorker, with the same submitFlagRun/extras pattern the flags use in src/crew/steps.ts; a per-candidate Step list, `steps` mode, one step per candidate named examine-NNN, checkpoints in <storeDir>); (4.4) wire it in src/cli/run.ts cliEnv's scout function: when env/omega switch scoutGraph is on (the run's OmegaSwitches are env.omega; for a resume they come from meta.omega) call runScoutAsWorkflow({..., storeDir: <crewDir>/scout/<repo>, extras}) instead of runScout. fakeEnv does not need it. Save the candidate list with the existing writeAtomic helper (omega.ts). Constraints: no new dependencies; never edit an existing test; keep existing log event names/shapes; Windows-safe; no any in new code; short functions; reuse code instead of copying blocks (SonarQube fails >3% duplicated new lines); with scoutGraph off everything behaves as before. Do not touch src/agents/*, src/crew/steps.ts. No git commit. If your shell does not start in the sandbox, run checks through the escalated route. Run node --test src/scout/*.test.ts then npm test. Reply with files changed and totals.

=== SPEC ===
Phase 4: Scout's scan as an Omega workflow (2.5 to 3 h)

Today a kill during Scout's scan of a repo throws away every candidate already examined (each one runs its baseline tests, minutes each), because nightWork saves queue-<repo>.json only after the whole scan. This phase makes the scan an Omega workflow with one checkpointed step per candidate, so a resume continues from the next candidate.

Files: create src/scout/scoutGraph.ts, src/scout/scoutGraph.test.ts; modify src/scout/scout.ts, src/cli/run.ts (the scout function in cliEnv).

Interfaces produced:

ts
// src/scout/scout.ts (refactor, behaviour unchanged)
export interface ExamineContext { o: ScoutOptions; repoDir: string; adapter: TargetAdapter; branchPrefix: string; maxFiles: number; fileCount: Map<string, number>; openBranches: Set<string> }
export async function prepareScout(o: ScoutOptions): Promise<{ ctx: ExamineContext; candidates: Candidate[] }>; // discover, rank, scout_rank event, open PR lookup
export async function examineCandidate(ctx: ExamineContext, c: Candidate): Promise<QueueEntry>; // today's loop body, writes queue_entry
// runScout keeps its signature: prepareScout, then examineCandidate in a loop with today's limit and shouldStop rules, then queue.json as today.

// src/scout/scoutGraph.ts
export async function runScoutAsWorkflow(o: ScoutOptions & { storeDir: string; log: StepLog; extras?: OmegaRunExtras }): Promise<QueueEntry[]>;
[ ] 4.1 Refactor first. Split runScout into prepareScout and examineCandidate as above, with runScout calling them. Gate for this step: node --test src/scout/*.test.ts and npm test pass with no test edited. Commit.
[ ] 4.2 Tests first for runScoutAsWorkflow (scoutGraph.test.ts, with the fake discover, baseline, countFiles, decide and listOpenBranches options the Scout tests already use):
the returned entries equal runScout's entries for the same fakes (same order, same decisions).
<storeDir>/candidates.json holds the ranked candidate list after the first call.
kill after candidate 3 of 6 (a fake baseline that aborts on its 4th call), then call again: baseline is called only for candidates 4 to 6, the discover fake is not called again (the list comes from candidates.json), and the entries equal an unkilled run's.
limit: 2 queues 2, and the remaining candidate steps return { skipped: "limit reached" } without calling baseline; the result lists only the examined entries, as runScout does.
shouldStop returning true before candidate 2 writes scout_stopped_early with unexamined as today, and the later steps skip.
[ ] 4.3 Implement runScoutAsWorkflow. First call: prepareScout, then save candidates to <storeDir>/candidates.json with writeAtomic. A later call (file exists): load the list from the file instead of calling discover, and rebuild only the cheap parts of the context (fileCount for the saved list, openBranches fresh). Steps: one Step per candidate, named examine-<index> with the index zero-padded to 3 digits (simple node ids; the flag name is in the step's output and in its label, "Scout examines <flag>"), run through submitFlagRun and runWorker (the same Omega worker as the flags, with extras from Phase 2 so the scan lands in the run store too). Each step body: honour limit (count queued entries among earlier results) and shouldStop, then examineCandidate. Return the entries from the step results, in order.
[ ] 4.4 Wiring. In cliEnv's scout function, when env.omega?.scoutGraph, call runScoutAsWorkflow({ ..., storeDir: <crewDir>/scout/<repo> }) instead of runScout. nightWork already reuses queue-<repo>.json when it exists, so a finished scan changes nothing; after a kill mid-scan the queue file doesn't exist yet, and the new path resumes from the checkpoint. startRun and resumeRun (single target) use the same switch.
[ ] 4.5 Gate: turn scoutGraph on; section 4's commands; Phase 8.1's Scout kill point. Real-flag check: Phase 8.3 run D. Commit Scout's scan as an Omega workflow, one step per candidate (Claude Code); decisions entry; merge.


## Reply
Steps 4.1 to 4.4 are done. `node --test src/scout/*.test.ts` passes (58 tests) and `npm test` passes (584 tests, 0 failures). I didn't commit. I haven't done 4.5, the real-flag and kill-point gate.

Files changed:
- **`src/scout/scout.ts` (4.1):** I split `runScout` into `prepareScout`, `examineCandidate` and `ExamineContext`, and `runScout` now calls them. I also exported a `rebuildContext` helper for the resume path. Log events and shapes are unchanged, and no existing test was edited. I rewrote the file in full, which changed its line endings from CRLF to LF. Git will normalise them back.
- **`src/scout/scoutGraph.test.ts` (4.2, new):** 5 tests covering the five cases in the spec.
- **`src/scout/scoutGraph.ts` (4.3, new):** `runScoutAsWorkflow` does the following:
  - It saves the ranked candidates to `<storeDir>/candidates.json` with `writeAtomic`, and reloads them on a later call instead of running discover.
  - It builds one step per candidate, named `examine-000` and so on (0-based), and runs them through `submitFlagRun` and `runWorker`, passing `extras` through.
  - Each step honours the limit (returning `{skipped:"limit reached"}`) and `shouldStop` (logging `scout_stopped_early` once, then `{skipped:"stopped"}`).
  - If the run didn't finish, it throws, so a partial scan is never taken as a complete queue.
- **`src/cli/run.ts` (4.4):** a new `scoutGraphOpts` helper passes `scoutDir`, `omega` and `extras` to `env.scout` from `startRun`, `resumeRun` (using `meta.omega`) and `nightWork`. `cliEnv.scout` calls `runScoutAsWorkflow` when `omega.scoutGraph` is on and `runScout` otherwise. The store directory is `<crewDir>/scout/<repo>`.

Assumptions:
- The run id is `scout-scan`, because `safeSessionId` needs at least 8 characters.
- The step's flag name is in its output, not a label. `runWorker` fixes the step description, and I wasn't to touch `src/crew`.
- The kill test simulates a kill by throwing from `log.write` during candidate 4's `queue_entry`. A throwing baseline fake is caught by `examineCandidate` and turned into a held entry. So baseline is called 4 times before the kill and 3 times after the resume.
- The sandboxed shell wouldn't start (MXC `CreateProcessSecurityEnvironment` error), so I ran the checks through the escalated route.

Both checks pass when run on their own, and each exited 0. I did not commit.

- **`node --test src/scout/*.test.ts`:** 58 tests, 58 pass, 0 fail. That includes the 5 new `scoutGraph` tests and every existing Scout test, none edited.
- **`npm test`:** 584 tests, 584 pass, 0 fail.

My earlier `Select-String` run had hidden four failing test files (`run.test.ts` and three others). They were caused by a malformed line I'd left in `src/cli/run.ts`, which I then fixed. None of the checks I ran after that fix show a failure.

Both runs needed the escalated route, because the sandboxed shell can't spawn processes (MXC `CreateProcessSecurityEnvironment` error).

Still not done: 4.5, the real-flag check and the kill-point gate.
