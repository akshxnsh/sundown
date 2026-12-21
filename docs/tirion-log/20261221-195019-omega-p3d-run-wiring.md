# Tirion call: omega-p3d-run-wiring
- time: 2026-12-21T19:50:19.9743118+05:30
- finished: 2026-12-21T19:52:35.3504743+05:30
- session_id: sess_5c9adef48884ac7a
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 387327

## Prompt
Task P3d for Sundown (Node >=22.18 ESM, TypeScript via type stripping, node:test). The whole Phase 3 spec is below for context. Already done and merged into this branch: courtLoop helpers + src/agents/courtSteps.ts (CourtStepDeps etc.) and graph support in src/crew/omega.ts. Another worker is adding to src/crew/steps.ts at the same time: flagGraph(), and StepDeps gaining optional `court?: { make(ctx: CourtContext): CourtStepDeps }`, `retrySurgeon?(ctx: CourtContext & { retryReason: string }): Promise<SurgeryResult>`, `scoutRecheck?(entry: QueueEntry): Promise<string | undefined>`, plus an optional `omega?: OmegaSwitches` on the runFlags options. Do NOT touch src/crew/steps.ts or src/agents/*. Implement ONLY steps 3.7 and 3.10: (3.7) in src/cli/run.ts realDeps: add retrySurgeon, scoutRecheck, and court.make(ctx) built from one shared local function courtClosures(ctx) that today's runCourtLoop call ALSO uses (so nothing is duplicated); countingDeps must also count retrySurgeon and the graph Test Medic call as tirion_call events (agents surgeon and testMedic); no court.json on the graph path; pass the run's omega switches to runFlags in work() and nightWork() (the option is `omega`). (3.10) fakeEnv in run.ts gets court.make, retrySurgeon and scoutRecheck built from simple fakes (checks pass, Sonar OK, no hold) so scripts/plug-test.mjs goes through courtCheck, testMedic and courtVerdict when courtGraph is on; scripts/plug-test.mjs may be touched only if needed (its existing checks must stay). Add NEW tests only (run.test.ts append) for what you add: e.g. fakeEnv with omega courtGraph true runs a flag to ready through the graph and logs step_start for courtCheck, testMedic, courtVerdict, and a court_verdict event. Existing tests unchanged. Constraints: no new dependencies; keep existing log event names/shapes; Windows-safe; no any in new code; short functions; no duplicated blocks. No git commit. If your shell does not start in the sandbox, run checks through the escalated route. Because the other worker is mid-edit in steps.ts, your tests that need flagGraph may fail until it lands; run node --test src/cli/run.test.ts at the end and report what depends on the other worker. Reply with files changed and test totals.

=== SPEC ===
Phase 3: Court's loop and Test Medic as real Omega steps (4 to 5 h)

This removes court.json, the hidden 45-minute step and the no-op Test Medic step. Each pass of Surgeon, Court's checks, Test Medic and Court's verdict becomes its own checkpointed Omega step, and Court sending work back is a labelled Omega loop edge. It is the Better tier: courtVerdict reads the PR's quality gate and open Sonar issue keys and routes the flag back to Surgeon with them.

Graph (shape verified in omega-api-checks/loop-resume-runstore-check.mjs):

__input → scout
scout → surgeon             label "Scout hands the flag to Surgeon",      condition: { path: "output.content.held", equals: false }
scout → report              label "Scout holds the flag",                 condition: { path: "output.content.held", equals: true }
surgeon → courtCheck → testMedic → courtVerdict
courtVerdict → surgeon      loop edge, label "Court sends the flag back to Surgeon with the reason",
                             loop: { until: { path: "output.content.again", equals: false }, maxPasses: 3 }
courtVerdict → report       label "Court hands the verdict and PR to Night Editor",
                             condition: { path: "output.content.again", equals: false }
courtVerdict → report       kind: "fallback", label "Court is out of passes"
report → __final

Measured facts the code must respect:

workflowEdge() has no loop option; build the loop edge as { ...workflowEdge("courtVerdict", "surgeon", { label }), loop: { until, maxPasses: 3 } }.
A tool step's output is wrapped in conditions: use output.content.<field>, not output.<field> (with output.again the loop never ended).
When maxPasses is reached with again still true and no fallback edge, the run ends "succeeded" without running report. The fallback edge prevents that (measured).
On resume mid-loop, Omega restores the loop pass from the checkpoint and does not rerun finished steps of the current or earlier passes (measured: kill at pass 2, resume ran only what was left).
After a resume, checkpoint.state.nodes[n].content holds each node's newest output. A step may read only outputs of nodes that ran earlier in the same pass, plus courtVerdict of the previous pass (for the retry reason). Never read a later node's output.
maxSupersteps defaults to 64; set maxSupersteps: 200 on the runner.
The scout step must always return held as a boolean, so exactly one of its two conditional edges is taken.

Files: create src/agents/courtSteps.ts, src/agents/courtSteps.test.ts; modify src/agents/courtLoop.ts (helpers exported), src/crew/omega.ts (graph support), src/crew/steps.ts (flagGraph), src/cli/run.ts (realDeps and fakeEnv additions), src/crew/steps.test.ts (new tests).

Interfaces produced:

ts
// src/crew/omega.ts
export interface EdgeSpec { from: string; to: string; label: string; condition?: AgentWorkflowCondition; loop?: { until: AgentWorkflowCondition; maxPasses: number }; kind?: "fallback" }
export interface FlagGraph { steps: Step[]; edges: EdgeSpec[]; first: string; last: string }
// runWorker opts: steps: Step[] (today's linear path, unchanged) OR graph: FlagGraph. Exactly one.

// src/agents/courtLoop.ts (helpers moved out of runCourtLoop's body; runCourtLoop calls them; behaviour unchanged)
export function skipDetail(name: string, results: Check[]): string | undefined;
export function withSkips(results: Check[], names: Check["name"][]): Check[];
export async function waitSonarWithInfraRetry(o: { pr: CourtPr; sonar: CourtLoopOpts["sonar"]; rerunLocal(): Promise<Check[]>; log: CourtLoopOpts["log"]; flag: string; attempt: number; sleep(ms: number): Promise<void>; infraWaitMs: number; maxInfraRetries: number }): Promise<{ checks: Check[]; sonarMs: number }>;
export async function sendBack(o: { flag: string; attempt: number; checks: Check[]; reason: CourtLoopOpts["reason"]; onLesson?: CourtLoopOpts["onLesson"]; log: CourtLoopOpts["log"] }): Promise<string>; // writes send_back + lesson; returns the reason with every Sonar key
export function infraHold(o: { checks: Check[]; attempt: number; prUrl?: string; sonarMs: number; headSha: string; log: CourtLoopOpts["log"]; flag: string }): CourtVerdict;

// src/agents/courtSteps.ts
export interface CourtStepDeps {
  checks123: CourtLoopOpts["checks123"]; leftovers: CourtLoopOpts["leftovers"]; flagGone: CourtLoopOpts["flagGone"];
  openPr: CourtLoopOpts["openPr"]; sonar: CourtLoopOpts["sonar"]; reason: CourtLoopOpts["reason"];
  testMedic(failureOutput: string): Promise<unknown>; onLesson?: CourtLoopOpts["onLesson"]; onPr?: CourtLoopOpts["onPr"];
  log: StepLog; flag: string; maxRetries?: number; sleep?: (ms: number) => Promise<void>; infraWaitMs?: number;
}
export interface CourtCheckOut { attempt: number; pr: CourtPr; local: Check[]; behaviourFailure?: string }
export interface TestMedicOut { ran: boolean; pr?: CourtPr }
export interface CourtVerdictOut extends CourtVerdict { again: boolean }
export async function courtCheckStep(d: CourtStepDeps, attempt: number): Promise<CourtCheckOut>;
export async function testMedicStepV2(d: CourtStepDeps, check: CourtCheckOut): Promise<TestMedicOut>;
export async function courtVerdictStep(d: CourtStepDeps, check: CourtCheckOut, medic: TestMedicOut): Promise<CourtVerdictOut>;

// src/crew/steps.ts
export function flagGraph(a: StepArgs, state?: FlagState): FlagGraph;
// StepDeps gains (optional, used only by flagGraph): court?: { make(ctx: CourtContext): CourtStepDeps };
//   retrySurgeon?(ctx: CourtContext & { retryReason: string }): Promise<SurgeryResult>; scoutRecheck?(entry: QueueEntry): Promise<string | undefined>
// STEP_LIMITS_SEC gains: courtCheck: 1500, courtVerdict: 2400 (testMedic stays 600)
[ ] 3.1 Extract helpers in courtLoop.ts first (1 h). Move the infra-retry Sonar wait, the send-back block (reason, send_back event, lesson, missing Sonar keys) and the infra-held verdict into the exported functions above, and make runCourtLoop call them. Behaviour must not change. Gate for this step: node --test src/agents/courtLoop.test.ts src/agents/courtLoopParallel.test.ts src/agents/court*.test.ts all pass with no test edited. Commit.
[ ] 3.2 Tests first for courtSteps.ts (courtSteps.test.ts, fakes in the style of courtLoop.test.ts, sleep: async () => {}):
all checks pass and Sonar OK → courtVerdictStep returns outcome: "ready", again: false, prUrl set.
courtCheckStep with a behaviour failure → behaviourFailure equals the failing check's detail; testMedicStepV2 then calls testMedic(detail) once, re-opens the PR and returns { ran: true, pr } with the new headSha; courtVerdictStep then runs checks123("testMedic") once and waits on the new head.
no behaviour failure → testMedicStepV2 returns { ran: false } and never calls testMedic.
Sonar ERROR with issue keys ["AZ1","AZ2"] at attempt 1 → outcome: "retry", again: true, reasonForSurgeon contains AZ1 and AZ2, one send_back event with sonarIssueKeys: ["AZ1","AZ2"].
the same at attempt 3 (maxRetries 2) → outcome: "held", again: false.
Sonar infra failure twice → two infra_retry events, then outcome: "held" with the same text runCourtLoop gives.
build failed → leftovers is skipped: true with detail skipped (build failed).
the events push, pr_opened, sonar_wait, sonar_result have the same data shapes runCourtLoop writes (compare against one runCourtLoop run on the same fakes).
[ ] 3.3 Implement courtSteps.ts using only the exported helpers and court.ts checks. courtCheckStep: openPr() (push, open or reuse the draft), write push, pr_opened, sonar_wait with today's data, call onPr, then checks123("surgeon") (always "surgeon" here: Test Medic hasn't run yet in this pass) and withSkips(local, ["behaviour"]); behaviourFailure is the detail of the behaviour check that failed and is neither infra nor skipped. testMedicStepV2: if behaviourFailure, testMedic(detail), then openPr() again and onPr. courtVerdictStep: if medic.ran, checks123("testMedic") replaces the local results; then leftovers (unless skipDetail says skip) and flagGone with today's scope rule; then waitSonarWithInfraRetry on the newest PR head, and sonar_result; infra failures → infraHold; otherwise decideVerdict({ checks, attempt, maxRetries }); retry → sendBack(...) gives reasonForSurgeon; return { ...verdict, prUrl, again: verdict.outcome === "retry" }.
Today's loop overlaps leftovers with the behaviour check to save a few minutes per flag. The split runs them one after the other, which is accepted here. Restoring the overlap inside courtVerdictStep is optional and can come later.
[ ] 3.4 Graph support in omega.ts. runWorker accepts graph. Build tools from graph.steps the same way as today; defineWorkflow({ id, name, steps: [inputStep(INPUT_ID), ...toolSteps, outputStep(FINAL_ID, { inputFrom: \nodes.${graph.last}.content` })], edges: [workflowEdge(INPUT_ID, graph.first), ...graph.edges mapped to workflowEdge (loop spread on), workflowEdge(graph.last, FINAL_ID)] }). Runner options: journal: false, maxSupersteps: 200. Restored resultskeep readingcheckpoint.state.nodes[n].content. The resumelog event'sskipped= steps incompletedNodeIds; add loopPassfrom the checkpoint's loop tracker when present (log only). Phase 2's handoff labels come fromgraph.edges`.
[ ] 3.5 Scout re-check step. deps.scoutRecheck(entry) returns a hold reason or undefined: the flag must still appear at the tip of the base branch (git grep -l -F -- <flag> <baseBranch> in repoDir, through defaultGitRun), and no open PR may exist for sundown/<flag> (github.listOpenSundownBranches, already used by Scout). The scout step returns { held: false, ...today's echo }, or { held: true, reason }, which the guarded wrapper and heldFromResults already treat as a hold. Test in steps.test.ts with the fixture git repo the existing tests use: a flag removed on the base branch is held with "flag already removed on the base branch".
[ ] 3.6 flagGraph() in steps.ts. Steps, all wrapped by the existing guarded() (time limits, limit pause, holds):
scout: 3.5.
surgeon: prev = results.courtVerdict only when it is an object with again: true; attempt = prev ? prev.attempt + 1 : 1. Attempt 1 is today's surgeonStep. Attempts 2 and 3 are a.deps.retrySurgeon({ ...ctx, retryReason: prev.reasonForSurgeon }) through tirionCall (pacing and limit pause). Return { ...surgery, attempt }.
courtCheck: courtCheckStep(a.deps.court.make(ctx), results.surgeon.attempt); onPr sets state.prUrl.
testMedic: testMedicStepV2(...), its Tirion call through tirionCall.
courtVerdict: courtVerdictStep(...); write court_verdict with verdictLogData(verdict) (today countingDeps does this around runCourtLoop; on the graph, the step does it); on held, set state.heldReason, state.verdict and state.prUrl exactly as today's court step does.
report: today's reportStep with results.courtVerdict as the verdict; when there is none (Scout held), return { skipped: true }.
Edges and labels as in the graph above.
[ ] 3.7 realDeps in run.ts: add retrySurgeon (the body of today's court-loop surgeon closure for a retry: resetToSurgeonCommit with deriveSurgeonCommit, then runSurgeon with retryReason and lessons), scoutRecheck, and court.make(ctx) returning CourtStepDeps built from the same closures today's runCourtLoop call uses (checks123, leftovers, flagGone, openPr, sonar, reason, onLesson, testMedic). Factor those closures into one local function courtClosures(ctx) used by both, so nothing is duplicated. No court.json on the graph path. countingDeps must also count retrySurgeon and the graph's Test Medic call as tirion_call events (agents surgeon and testMedic).
[ ] 3.8 Choose the graph: in runOne (steps.ts), o.omega?.courtGraph → runWorker({ graph: flagGraph(args, state), ... }), else today's runWorker({ steps: flagSteps(args, state), ... }). The retry pass (retryHeld) is unchanged.
[ ] 3.9 Graph tests in steps.test.ts (fake deps, fake court deps, temp store):
ready on pass 1: steps run in order scout, surgeon, courtCheck, testMedic, courtVerdict, report; outcome done; one handoff event with source: "omega" per edge taken.
Sonar red on pass 1, green on pass 2: surgeon runs twice, the second time with a reason containing the issue keys; one send_back; outcome done.
three reds: held; report runs once; hold.verdict set.
behaviour failure on pass 1: testMedic runs Tirion once; Court then checks as "testMedic".
scout held: only scout and report run.
kill tests: a kill (the abort pattern run.test.ts uses) inside each of surgeon (pass 2), courtCheck, testMedic, courtVerdict and report, then a second runWorker on the same store. For each: the fakes of finished steps are not called again, the run ends with the same outcome as an unkilled run, and the log has a resume event.
[ ] 3.10 Plug test on the graph: scripts/plug-test.mjs uses fakeEnv, whose Court is one fake runCourtLoop. Give fakeEnv a court.make, retrySurgeon and scoutRecheck built from simple fakes (checks pass, Sonar OK, no hold), so the plug test goes through courtCheck, testMedic and courtVerdict when courtGraph is on.
[ ] 3.11 Gate: turn courtGraph on; section 4's commands, plus Phase 8.1's kill points for this graph. Real-flag check: Phase 8.3 runs B and C. Commit Court's send-back loop and Test Medic as Omega steps with a loop edge (Claude Code); decisions entry; merge.


## Reply
I implemented steps 3.7 and 3.10 in `src/cli/run.ts`. I also added one test to `src/cli/run.test.ts`. `node --test src/cli/run.test.ts` passes: 24 tests, 0 failures. That count includes the new test, and the existing tests are unchanged. The sandbox shell wouldn't start, so I ran the tests through the escalated route.

- **`courtClosures(ctx)`:** a new local function in `realDeps`. It builds `checks123`, `leftovers`, `flagGone`, `openPr`, `sonar`, `reason`, `onLesson`, `onPr` and `testMedic`. The existing `runCourtLoop` call spreads it, so those closures are no longer duplicated.
- **Graph deps:**
  - `court.make(ctx)` returns `courtClosures(ctx)` plus `log` and `flag`. It never writes `court.json`.
  - `retrySurgeon` resets to the Surgeon commit, then runs the Surgeon with `retryReason` and lessons.
  - `scoutRecheck` holds the flag with "flag already removed on the base branch" when `git grep` finds no match on the base branch. It also holds when an open PR exists for the flag's branch.
- **`countingDeps`:** it now writes `tirion_call` events for `retrySurgeon` (agent `surgeon`) and for the graph's Test Medic call (agent `testMedic`). The loop path still counts Test Medic itself.
- **Omega switches:** `work()` and `nightWork()` now pass `omega` to `runFlags`.
- **`fakeEnv`:** it gains `court.make` (from a new `fakeCourtDeps`: checks pass, Sonar OK, no hold), `retrySurgeon` and `scoutRecheck`. `scripts/plug-test.mjs` is untouched.

The new test is "fakeEnv with courtGraph runs a flag to ready through courtCheck, testMedic and courtVerdict". It checks `step_start` for those three steps, a `court_verdict` event and `ready: 1`. It passes, so `flagGraph` and the `omega` option were already in place from the other worker. I did not run `scripts/plug-test.mjs` itself.

Assumption: the new `StepDeps` fields are optional, per the spec. `tsc` has not been run, so type errors are not ruled out.

`node --test src/cli/run.test.ts` run on its own exits 0: 24 tests, 24 pass, 0 fail.

The 24 include the new courtGraph test. I ran it escalated because the sandbox shell would not start, and I did not run `tsc` or `scripts/plug-test.mjs`.
