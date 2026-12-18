# Tirion call: S4-taint-chokepoint
- time: 2026-12-19T02:56:41.0677212+05:30
- finished: 2026-12-19T02:57:25.6168294+05:30
- session_id: sess_706cc5e7484783a8
- resumed_from: 
- exit_code: 1
- estimated_usd_micros: 161727

## Prompt
SonarQube Cloud (akshxnsh_sundown) still flags tainted-data issues after our validation helpers: tssecurity:S8707 (path traversal) and tssecurity:S8705 (command argument injection). The full taint flows, source to sink, are in prompts/sonar-flows.txt (read it). Every flow starts at one source: the command-line arguments parsed in src/cli/oneflag.ts (`parseArgs`, line ~37); Sonar treats CLI args as LLM-controlled. Our validate.ts helpers are not recognised by Sonar as sanitizers, so the flows stay open.

Fix the root cause at the single chokepoint instead of at each sink:
1. In src/cli/oneflag.ts, immediately after parseArgs, convert every CLI value into a trusted value in the same function using constructs a taint analyser recognises: (a) for names and ids (flag, repo, adapter, target key, run id, retry reason length) test with an explicit regex `.test()` guard that throws, then build new strings from the matched groups (`match[0]`) rather than passing the original value on; (b) for directories and file paths (--repo-dir, --targets-file, --flag-file), resolve against a trusted root and check containment in that same function (`const root = path.resolve(process.env.SUNDOWN_WORKSPACE_ROOT ?? process.cwd() + "/..")`; `const full = path.resolve(root, value)`; throw unless `full === root || full.startsWith(root + path.sep)`; then use `path.relative`/`full` only after that guard; also require `fs.existsSync` for repo-dir); (c) for the flag-file inside the repo, check it is relative, has no `..` segment and stays inside repoDir the same way. Everything downstream (Surgeon, Court, Test Medic, godocker, tirion) must only receive these rebuilt values.
2. Keep the validate.ts checks inside the sinks as defence in depth, but do not rely on them to close the flows.
3. For the typescript:S8786 regexes (src/targets/config.ts:32, src/targets/typescript.ts:8-9) rewrite them so they have no super-linear backtracking (anchor, avoid nested quantifiers and overlapping alternations, or replace with string methods).
4. For the S4036 PATH finding at src/agents/court.ts:38, resolve any remaining bare executable name through src/tools/bins.ts.
No NOSONAR or any suppression comments. Add tests for the rejected inputs (path escaping the root, bad names). Run `npm test` (Go at C:\Program Files\Go\bin) until all pass. Reply with the test summary and a one-paragraph explanation of how each flow is now closed.


## Reply

