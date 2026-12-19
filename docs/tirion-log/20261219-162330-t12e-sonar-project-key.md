# Tirion call: t12e-sonar-project-key
- time: 2026-12-19T16:23:30.7144576+05:30
- finished: 2026-12-19T16:26:44.0610271+05:30
- session_id: sess_d42e8afb611956e1
- resumed_from: 
- exit_code: 0
- estimated_usd_micros: 336304

## Prompt
Bug (trial-night-08): src/cli/run.ts realDeps reads `SONAR_PROJECT_KEY` from the environment (line ~242) for every target. It is empty or the wrong project when running a target, so Court's SonarQube wait times out although the target fork's analysis exists. Fix: derive the project key per target: an optional `sonarProjectKey` key in sundown.targets.yml (src/targets/config.ts) wins; otherwise `<owner>_<repo>` from the target's `repo` ("akshxnsh/sundown-grafana" gives "akshxnsh_sundown-grafana"); never use the environment variable for targets. Do the same in src/cli/openpr.ts if it has the same pattern. Add tests for the derivation and the override. Done check: `npm test` passes. Reply with test summary and changed files only.


## Reply
`npm test` passes: 222 of 222. Without the `GOCACHE` workaround, the first run had 2 failures from Go build-cache "Access is denied" errors. I reran with `GOCACHE` set to `.gocache-tmp`, as your memory note says.

Targets no longer read `SONAR_PROJECT_KEY` from the environment. The project key is now `sonarProjectKey` from the target if set, otherwise `<owner>_<repo>` from `repo`. So `akshxnsh/sundown-grafana` gives `akshxnsh_sundown-grafana`.

Changed files:
- `src/targets/config.ts`: new optional `sonarProjectKey`, with a character check, and a new `sonarProjectKeyFor(target)` helper.
- `src/cli/oneflag.ts`: with `--target`, the parsed args now carry `sonarProjectKey`.
- `src/cli/run.ts`: `realDeps` takes `sonarProjectKey` from the target instead of the environment.
- `src/cli/openpr.ts`: uses the target's key and no longer reads `SONAR_PROJECT_KEY`. `openpr.ts` always runs with a target, so its old `akshxnsh_<repo name>` fallback in the code is never reached. I left it in place.
- `src/targets/config.test.ts`: new test for the derivation, the override, and rejection of an unsafe key.
- `src/cli/openpr.test.ts`: new test that the key comes from the target even when `SONAR_PROJECT_KEY` is set. I also changed the `makeSonar` mock in the existing `setup` helper so it records the key. The existing tests still pass.

I assumed `sonarProjectKey` should be limited to letters, digits, `_`, `.`, `:` and `-`. I did not add a `sonarProjectKey` entry to `sundown.targets.yml`.

I reran `npm test` on its own, with no pipe, using `GOCACHE` set to `.gocache-tmp`. It exited 0, with 222 of 222 tests passing and 0 failed.
