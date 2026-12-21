# Tirion call: omega-p1-tirion-worker
- time: 2026-12-21T18:45:38.6957236+05:30
- finished: 2026-12-21T18:50:49.2640000+05:30
- session_id: sess_f10384aea02e64d9
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 684136

## Prompt
Task P1 for Sundown (Node >=22.18 ESM, TypeScript via type stripping, node:test). Implement exactly the Phase 1 spec below. Global constraints: no new dependencies (only node:* and @future-agi/omega-core 1.5.0 already installed; read its .d.ts under node_modules/@future-agi/omega-core to confirm names); never edit an existing test (only add new tests/describes); with the omega switch off the behaviour, files and log events must be identical to today; keep existing log event names and shapes; Windows-safe (node:path, no shell:true); no any in new code; keep functions short and avoid duplicated blocks (share helpers, e.g. createJsonlParser) because SonarQube fails >3% duplication; no git commit (the caller commits). The switch flag is OmegaSwitches.tirionWorker in src/crew/omegaConfig.ts; run.ts gets switches via meta.omega / env.omega (see work(), nightWork(), startRun, resumeRun, startNight, resumeNight). Note: sundown.omega.json stays all false in this task. Your shell tool may not run; if it does, run: node --test src/crew/omegaWorkers.test.ts src/tools/tirion.test.ts then npm test. Write tests first. Reply with files changed and any step you could not verify.

=== SPEC ===
Phase 1: Tirion as an Omega-supervised worker (2 to 2.5 h)

This is Cookbook 52's pattern and the "hand every code change to Tirion" half of the Best tier. Every Tirion call in Sundown already goes through runTirion (Surgeon surgeon.ts:158, Test Medic testMedic.ts:158, Scout's tirionAskModel decide.ts:98), so changing runOnce covers all of them.

Files: create src/crew/omegaContext.ts, src/crew/omegaWorkers.ts, src/crew/omegaWorkers.test.ts; modify src/tools/tirion.ts, src/tools/tirion.test.ts (new tests only), src/crew/omega.ts (sets the context), src/cli/run.ts (configures once per run).

Omega API, as measured in the installed 1.5.0 (working script: omega-api-checks/subagent-supervisor-check.mjs):

new SubagentSupervisor({ store }); supervisor.start(input): Promise<SubagentSessionRecord>; supervisor.wait(id): Promise<SubagentSessionRecord>; supervisor.cancel(id, reason); supervisor.dispose().
input: SubagentRunInput = { task, profile, sandbox, cwd, stdin?, trace?, parent?, metadata?, signal?, timeoutMs?, onStdoutChunk?, onStderrChunk? }. The task goes to the child's stdin unless stdin is given.
task must be a non-empty string: a session saved with task: "" makes FileSubagentSessionStore.list() throw "Invalid subagent session record" for the whole file (measured).
createShellSubagentProfile({ id, name, runtime: "code-agent", command, args, timeoutMs, description, metadata }).
new LocalSandbox({ mode: "local", root, inheritEnv }). cwd must be inside root. inheritEnv: false passes only about 6 variables (measured), which would drop what Tirion needs on Windows (APPDATA, USERPROFILE, LOCALAPPDATA), so use inheritEnv: true.
Statuses: succeeded (exit 0), failed, timed_out (measured: killed at its timeoutMs), cancelled (measured). record.result has exitCode, stdout, stderr, durationMs.
onStdoutChunk streams stdout as it arrives (measured), so the JSONL parser keeps running live.
Store files are encrypted by default (omega-encrypted-store v2 header, key in ~/.omega/store.key). OMEGA_STORE_ENCRYPTION=off writes plain JSON (Phase 2 sets it).

Interfaces produced:

ts
// src/crew/omegaContext.ts
export interface OmegaContext { nightRunId?: string; flag?: string; workflowRunId?: string; nodeId?: string; role?: string }
export const omegaContext: AsyncLocalStorage<OmegaContext>;
export function currentOmegaContext(): OmegaContext; // {} outside any run

// src/crew/omegaWorkers.ts
export interface WorkerRun { exitCode: number | null; stderr: string; status: "succeeded" | "failed" | "timed_out" | "cancelled"; sessionId: string }
export function configureOmegaWorkers(o: { enabled: boolean; omegaDir?: string; trace?: TraceSink }): void;
export function omegaWorkersEnabled(): boolean;
export async function runSupervisedCommand(o: {
  role: string;            // "surgeon" | "testMedic" | "scout" | "system"; profile id `tirion-${role}`
  command: string; args: string[]; cwd: string; task: string; timeoutMs: number;
  onStdoutChunk(chunk: string): void;
}): Promise<WorkerRun>;
export class TrimmedSessionStore implements SubagentSessionStore { constructor(inner: SubagentSessionStore, keepChars?: number /* 65536 */) }
[ ] 1.1 Tests first (omegaWorkers.test.ts, using src/tools/fake-tirion.mjs with command: process.execPath):
runSupervisedCommand returns status: "succeeded", exitCode: 0, and the chunks passed to onStdoutChunk, joined, contain "stream_header".
Inside omegaContext.run({ flag: "f1", nodeId: "surgeon", role: "surgeon", nightRunId: "n1" }, fn), the store at <omegaDir>/sessions/f1.json then lists exactly 1 session with profileId: "tirion-surgeon", runtime: "code-agent", parent.agentId: "surgeon", parent.workflowNodeId: "surgeon", parent.runId: "n1".
A stored session's result.stdout is at most 65536 characters when the child prints more (a 10-line script written into the test's temp dir that prints 200,000 characters).
timeoutMs: 1500 on the fake with FAKE_DELAY_MS=60000 gives status: "timed_out" in under 5 seconds.
A call outside any context stores into <omegaDir>/sessions/_night.json.
[ ] 1.2 Implement omegaContext.ts with node:async_hooks AsyncLocalStorage.
[ ] 1.3 Implement omegaWorkers.ts. One SubagentSupervisor per store file (cache in a Map<string, SubagentSupervisor> keyed by store path; dispose all on process.once("exit")). Store path: <omegaDir>/sessions/<safeFlagName(flag) or "_night">.json, wrapped in TrimmedSessionStore (trims task to 8000 characters and result.stdout/result.stderr to their last 65536, on both save and update). When configureOmegaWorkers was never called (unit tests), use InMemorySubagentSessionStore. Profile: createShellSubagentProfile({ id: \tirion-${role}`, name: `Tirion (${role})`, runtime: "code-agent", command, args, timeoutMs, description: `Tirion coding agent working for Sundown's ${role}`, metadata: { role, flag } }). Start with { task, stdin: "", profile, sandbox: new LocalSandbox({ mode: "local", root: cwd, inheritEnv: true }), cwd, trace, parent: { agentId: role, runId, workflowRunId, workflowNodeId }, metadata: { flag, role }, onStdoutChunk }(omit undefined parent fields), thenwait. Map: exitCode = result?.exitCode ?? null(null fortimed_outandcancelled), stderr = result?.stderr ?? record.error ?? ""`.
[ ] 1.4 Live text tail for the UI (Phase 6). In onStdoutChunk, keep the last 4000 characters of text_delta text (parse only lines with "type":"text_delta") and write <omegaDir>/live-tirion.json = { sessionId, role, flag, startedAt, updatedAt, text } at most once every 2 seconds, with the existing atomic write (writeAtomic in omega.ts); write it once more with ended: true when the session ends. A failed write is ignored. Test: after a fake run the file exists with ended: true and role.
[ ] 1.5 Modify src/tools/tirion.ts. Rename today's runOnce to runOnceDirect (unchanged body). New runOnce(o, prompt, resumeId, timeoutSec): if !omegaWorkersEnabled() return runOnceDirect(...). Otherwise write the prompt file exactly as today, build the same args (--prompt @file, --prompt-permission-mode fail-on-ask, --format jsonl, --timeout, --resume), and call runSupervisedCommand({ role: o.agent ?? "system", command: o.bin ?? process.env.TIRION_BIN ?? "tirion", args: [...(o.binArgs ?? []), ...args], cwd: safeCwd(o.cwd), task: prompt, timeoutMs: timeoutSec * 1000 + 10_000, onStdoutChunk }). Move today's line-splitting handle logic into one shared createJsonlParser(out: Attempt, o: TirionOpts): { push(chunk: string): void; end(): void } used by both paths, so nothing is duplicated (Sonar). Build Attempt from the parser and the WorkerRun (stderrTail = stderr.slice(-2048)). Delete the prompt temp dir in finally. runTirion itself does not change, so retry-by-resume, limit detection and logging stay the same.
[ ] 1.6 Worker-path tests in tirion.test.ts: a new describe that calls configureOmegaWorkers({ enabled: true, omegaDir: tmp }) and repeats four existing cases through the worker path: success (ok: true, session id sess_fake123); FAKE_LIMIT=1 gives limited: true with the limit line from stderr; FAKE_FAIL_FIRST=1 retries with --resume; FAKE_OUTCOME_FAIL_FIRST=1 retries. configureOmegaWorkers({ enabled: false }) in after.
[ ] 1.7 Context in src/crew/omega.ts runWorker: wrap each tool step's step.run(...) in omegaContext.run({ ...currentOmegaContext(), flag: rec.flag, nodeId: step.name, role: roleOfStep(step.name), workflowRunId }, () => step.run(...)). roleOfStep: scout and examine-* â†’ scout; surgeon â†’ surgeon; testMedic â†’ testMedic; court, courtCheck, courtVerdict â†’ court; report â†’ nightEditor. Take workflowRunId from the runner's workflow.started event (event.workflowRunId).
[ ] 1.8 Wiring in run.ts: in startRun, resumeRun, startNight and resumeNight, once the run id is known: configureOmegaWorkers({ enabled: switches.tirionWorker, omegaDir: join(runsRoot, "crew", runId, "omega") }) and omegaContext.enterWith({ nightRunId: runId }).
[ ] 1.9 Gate: node --test src/crew/omegaWorkers.test.ts src/tools/tirion.test.ts; turn tirionWorker on; section 4's commands. Check that the plug test's run has runs/crew/<plug run>/omega/sessions/fake_flag.json, and that its line "Tirion session id after resume equals the one before the kill" still passes. Real-flag check: Phase 8.3 run A. Commit Tirion runs as an Omega-supervised worker (Cookbook 52) (Claude Code); decisions entry; merge.

Could break: Windows resolution of tirion (same as today: spawning without a shell needs tirion.exe or TIRION_BIN; preflight already runs tirion --version the same way), and killing a stuck Tirion (the supervisor's timeout kills the child; night.mjs still kills the whole tree on a hard stop).



## Reply
Phase 1 is implemented behind `tirionWorker`. `node --test src/crew/omegaWorkers.test.ts src/tools/tirion.test.ts` passes (17 tests), and `npm test` passes (552 tests, 0 failing).

I wrote the tests first and made no commit.

**Files changed**
- `src/crew/omegaContext.ts` (new): `omegaContext` and `currentOmegaContext()`.
- `src/crew/omegaWorkers.ts` (new): `configureOmegaWorkers`, `omegaWorkersEnabled`, `runSupervisedCommand`, `TrimmedSessionStore`, and the supervisor cache that is disposed on `process.once("exit")`. It also writes the `live-tirion.json` text tail. The write happens at most every 2 seconds and once more with `ended: true`.
- `src/crew/omegaWorkers.test.ts` (new): five tests covering success and streaming, per-flag session and parent lineage, the 65536 trim, `timed_out` in under 5 seconds, and the `_night.json` and live-file case.
- `src/tools/tirion.ts`: `createJsonlParser` is shared by both paths. `runOnce` now picks the worker path or `runOnceDirect`. `buildArgs` and `writePrompt` are shared helpers.
- `src/tools/tirion.test.ts`: one new describe with four worker-path cases (success, limit, resume retry, outcome-fail retry), and no existing test edited.
- `src/crew/omega.ts`: each step runs inside `omegaContext.run`, using `roleOfStep` and the `workflowRunId` taken from the `workflow.started` event.
- `src/cli/run.ts`: `enableOmegaRun` is called in `startRun`, `resumeRun`, `startNight` and `resumeNight`.

**Not verified**
- **Gate 1.9:** I did not turn `tirionWorker` on, run the plug test or section 4's commands, or do the Phase 8.3 real-flag check. `sundown.omega.json` is still all false.
- **Tirion resolution on Windows:** I did not run the real `tirion` binary, so resolution there is untested.

**Assumptions**
- The shell sandbox could not start commands here (MXC error), so I ran the tests with escalation.
- `TrimmedSessionStore` uses explicit fields because Node's type-stripping mode rejects constructor parameter properties.
- `exitCode` is forced to `null` for `timed_out` and `cancelled`.
- An empty task is replaced with `"(empty task)"`, because a session saved with an empty task breaks `FileSubagentSessionStore.list()`.

Both checks passed when I ran them on their own, with no pipe or later statement.

- **`node --test src/crew/omegaWorkers.test.ts src/tools/tirion.test.ts`:** exit 0, 17 tests passed, 0 failed. That includes the four new worker-path cases.
- **`npm test`:** exit 0, 552 tests passed, 0 failed.

I ran both unsandboxed, because the sandbox can't start commands on this host. The gate 1.9 steps are still unrun, as I said earlier.
