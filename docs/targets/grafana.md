# Grafana target dossier

Fork: `akshxnsh/sundown-grafana` (SonarQube key `akshxnsh_sundown-grafana`). Research only. Nothing here was committed to the fork. Measured on a 4-core, 15 GB Linux container, Dec 18 2026.

## How flags work

- Definition: one entry per flag in `pkg/services/featuremgmt/registry.go`. "On by default" means `Expression: "true"`. The stage (`Stage`) is a separate field.
- The registry has 42 entries with `Expression: "true"`. Of those, 30 are `GeneralAvailability`, and 24 of the 30 are older than 12 months by their created date. The rest are PublicPreview or Deprecated and should not be auto-removed.
- Age comes from `pkg/services/featuremgmt/toggles-gitlog.csv` (flag name, created date). It is committed, so a shallow clone is enough.
- The `Generate{...}` field decides what gets generated: `LegacyGo` gives a `Flag<Name>` constant in `toggles_gen.go`; `LegacyFrontend` gives a field in `packages/grafana-data/src/types/featureToggles.gen.ts`; `React` gives hook code in `packages/grafana-runtime/src/internal/openFeature/openfeature.gen.ts` and `openfeature-types.gen.d.ts`.
- Go read sites: `features.IsEnabledGlobally(featuremgmt.FlagX)`, `features.IsEnabled(ctx, featuremgmt.FlagX)`, or OpenFeature `client.Boolean(ctx, featuremgmt.FlagX, default, ...)`. Tests force a flag with `featuremgmt.WithFeatures(featuremgmt.FlagX)` or `setting.NewInMemoryFlag(...)` on an OpenFeature test provider.
- TS read sites: `config.featureToggles.x` or `useBooleanFlagValue('x', default)` from `@openfeature/react-sdk`. Tests force it with `setBooleanFlags({x: true})`.

## Regenerating

`make gen-feature-toggles` runs `go test ./pkg/services/featuremgmt/...` once. The first run fails on purpose and rewrites the generated files, the second run passes.

| Run | Time |
| --- | --- |
| Cold (downloads Go 1.27.5 toolchain and modules) | 2 min |
| Warm, flag removed | 7 to 9 s |

Files it rewrote when a flag was deleted from `registry.go`:

- Always: `pkg/services/featuremgmt/toggles_gen.csv`, `toggles_gen.json`.
- If `LegacyGo`: `toggles_gen.go`.
- If `LegacyFrontend`: `packages/grafana-data/src/types/featureToggles.gen.ts`.
- If `React`: both openfeature `.gen` files.
- If it has docs (not `HideFromDocs`): `docs/sources/setup-grafana/configure-grafana/feature-toggles/index.md`.

Do not hand-edit generated files. `toggles-gitlog.csv` was not changed by a removal.

## Commands to verify a removal

Go: `gofmt -l <dirs>`, `go build ./pkg/<touched>/...`, `go test ./pkg/<touched package>/`, then `make gen-feature-toggles`. Lint (`golangci-lint`) was not run here.
TS: `pnpm install --frozen-lockfile --ignore-scripts` once (about 10 s with warm cache; the repo asks for Node 26 and pnpm 12.29 but Node 22 worked for jest), then `npx jest <test files> --silent` (about 27 s for three files). Type check (`pnpm typecheck`) and `eslint` were not run: the whole-repo type check is too heavy for this container, so the adapter should run `tsc` only on the touched project.

## Trial removals (by hand, then discarded)

1. `rememberUserOrgForSso` (Go). Deleted the registry entry; collapsed the read site at `pkg/services/authn/authnimpl/sync/user_sync.go:835` to its enabled branch; deleted the one test case that forces the flag off and the `disableRememberUserOrgForSso` field and `if` in `user_sync_test.go`; emptied `defaultFeatureFlags` there. Regenerated. Result: `go build ./pkg/services/authn/...` passed (2 min cold, mostly dependency download), `go test ./pkg/services/authn/authnimpl/sync/` passed in 22 s. `gofmt` flagged the test file once after the edit, so run it. Generated diff: `toggles_gen.{go,json,csv}`, `featureToggles.gen.ts`.
2. `otelLogsFormatting` (TS). Deleted the registry entry and removed the two `useBooleanFlagValue` calls in `LogLineContext.tsx` and `LogListContext.tsx`. Regenerated: five generated files changed (docs index, `featureToggles.gen.ts`, both openfeature files, csv/json). Jest on `LogList.test.tsx`, `LogLineContext.test.tsx`, `processing.test.ts`: 115 pass, 1 fails: "Does not perform OTel-related actions when the flag is disabled" (`LogList.test.tsx:224`). That test has to be deleted, which is the expected cost of removal. Not done in the trial: the flag is also carried as a parameter named `otelLogsFormattingEnabled` through `processing.ts`, `LogList.tsx`, `LogListFieldSelector.tsx`, `suggestedFields.tsx`, `LogsTable.tsx` and `LogLine.test.tsx`. A real removal has to decide whether to thread it out of those too (hard) or leave a constant (partial).

## Candidate flags

Difficulty: easy = one read site, a few tests; medium = several sites, or Go plus TS; hard = flag threaded through many files or touching docs and upgrade guides.

| Flag | Lang | Definition | Read sites (non-test) | Tests that force it | Difficulty |
| --- | --- | --- | --- | --- | --- |
| `rememberUserOrgForSso` | Go | `registry.go:2637` (GA, 2026-02-25) | `pkg/services/authn/authnimpl/sync/user_sync.go:835` | `user_sync_test.go:46, 231, 983-995` | Easy (trial passed) |
| `onlyStoreActionSets` | Go | `registry.go:2166` (GA, 2025-10-20) | `pkg/services/accesscontrol/resourcepermissions/service.go:740`; comments in `pkg/services/authz/rbac/mapper.go:21, 531` | none found by flag constant | Easy but behaviour-sensitive (RBAC) |
| `enableSCIM` | Go | `registry.go:1434` (GA, 2024-11-07) | `pkg/services/authn/authnimpl/registration.go:132` | none found | Easy (docs row to regenerate) |
| `awsAsyncQueryCaching` | Go | `registry.go:319` (GA, 2023-07-21) | `pkg/services/caching/service.go:214` | `pkg/services/pluginsintegration/clientmiddleware/caching_middleware_test.go:128` | Easy |
| `renderAuthJWT` | Go | `registry.go:192` (GA, 2023-04-03) | `pkg/services/rendering/rendering.go:105` | `rendering_test.go:386-438`, `auth_test.go:241` | Medium; `upgrade-v13.0/index.md:111` tells admins to set `renderAuthJWT = false`, so the doc needs rewording |
| `useSessionStorageForRedirection` | Go + TS | `registry.go:1393` (GA, 2024-09-23) | Go: `contexthandler.go:117`, `authn/authn.go:287`, `api/login_oauth.go:44`, `api/login.go:200, 210`. TS: `public/app/app.ts:361`, `LoginCtrl.tsx:49`, `context_srv.ts:136` | `api/login_oauth_test.go:228`; e2e `e2e-playwright/dashboards-suite/{section,dashboard}-login-title.spec.ts` | Medium to hard; spans Go and TS and a "FIXME remove after rollout" field in `contexthandler/model/model.go:39` |
| `otelLogsFormatting` | TS | `registry.go:1988` (GA, 2025-07-16, React generated) | `LogLineContext.tsx:129`, `LogListContext.tsx:283`, threaded as a parameter into 6 more files | `LogList.test.tsx` (many), `LogLineContext.test.tsx:686,746`, `processing.test.ts:398-448` | Hard (trial: 1 test fails, parameter threading remains) |
| `inlineLogDetailsNoScrolls` | TS | `registry.go:2699` (GA, 2026-03-11) | `LogLineDetails.tsx:244` only | none found | Easy |

Flags that look easy but are not usable evidence: `cloudWatchCrossAccountQuerying`, `lokiQuerySplitting`, `awsDatasourcesTempCredentials`, `useKubernetesShortURLsAPI`, `cloudWatchNewLabelParsing`, `azureMonitorPrometheusExemplars`, `cloudWatchRoundUpEndTime`, `azureMonitorEnableUserAuth`, `lokiLabelNamesQueryApi`, `alertingRuleRecoverDeleted`, `annotationPermissionUpdate`. Each has no read site in this repo (only the registry, generated files and a docs table), because the data source plugins read them from outside the tree. Removing one would delete a flag that other code may still ask for. Scout should rank these as "needs a person" (held), not "easy".

Not confirmed: `logsTablePanelNG` and `profilesHeatmap` appeared as on-by-default GA, but `logsTablePanelNG` has no hits outside generated files in this clone; treat as unverified.

## Notes for Scout

- Ages: all dates in `toggles_gen.csv` are creation dates. 24 of the 30 on-by-default GA flags are older than 12 months; the earlier "62 on by default" count included PublicPreview and Deprecated stages.
- Grafana is a Go workspace (`go.work`). Run Go commands from the repo root.
- Run only the touched package's tests. Building `./...` is far too heavy for one flag.
