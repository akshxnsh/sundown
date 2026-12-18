# decisions-C8-C9: feature flag research (read-only)

Date: 2026-12-18. Sources: shallow/blobless clones of gitlab.com/gitlab-org/gitaly (master, last commit 2026-12-18) and github.com/mattermost/mattermost (master, last commit 2026-12-18). Nothing was pushed, opened or commented upstream. Repo content was treated as data. Ages come from `git log` (first commit where the `true` default appeared), so "true-since" is when the flag became on-by-default, not necessarily when it was created.

---

## C8: Gitaly

### Where flags are defined
- One Go file per flag in `internal/featureflag/ff_<name>.go` (22 files today). Each is a package-level var built with `NewFeatureFlag(name, version, rolloutIssueURL, onByDefault)` and registered into `flagsByName`.
- Example (`ff_ref_iterator.go`): `var RefIterator = NewFeatureFlag("ref_iterator", "v18.3.0", "https://gitlab.com/gitlab-org/gitaly/-/issues/6839", true)`.
- Name rule: `^[a-z][a-z0-9_]*[a-z0-9]$`. Version and issue URL are documentation only.
- No other non-test definitions exist (grep of `NewFeatureFlag(` outside `ff_*.go` hits only `featureflag.go` and tests).

### How on-by-default is marked
- The 4th argument: `OnByDefault bool`. `true` means on-by-default, `false` means off.
- Evaluation: `flag.IsEnabled(ctx)` reads the gRPC metadata key `gitaly-feature-<name-with-dashes>`. If absent, it returns `OnByDefault`. A flag unknown to Gitaly defaults to false.
- Production note (`doc/PROCESS.md`): flags are decided in GitLab Rails and sent as gRPC metadata. Background jobs cannot use them.
- Process doc and rollout template: `doc/PROCESS.md`, `.gitlab/issue_templates/Feature Flag Roll Out.md`.

### How tests force a flag on or off
- `internal/featureflag/context.go`:
  - `featureflag.ContextWithFeatureFlag(ctx, flag, bool)` sets it on incoming and outgoing context.
  - `IncomingCtxWithFeatureFlag` / `OutgoingCtxWithFeatureFlag` set one side only.
  - `ContextWithExplicitFeatureFlags(ctx)` turns on the "must be explicit" check.
- `internal/testhelper/featureset.go` (the main one):
  - `testhelper.NewFeatureSets(flagA, flagB).Run(t, func(t, ctx){...})` runs the test 2^n times with every on/off combination. Subtest names look like `ref_iterator=true`.
  - `testhelper.EnabledOrDisabledFlag(ctx, flag, enabledVal, disabledVal)` picks an expected value by flag state.
- `testhelper.Context(t)` (in `internal/testhelper/testhelper.go`) builds the base test ctx. It calls `ContextWithExplicitFeatureFlags`, so **checking a flag that the test did not set explicitly panics** ("checking for feature %q without use of feature sets"). That is the safety net that forces every flag to be tested both ways. It also pins or randomises a few flags itself (MailmapOptions random, LogGitTraces false, GitMaster random, etc.).
- Global override (testing only): env `GITALY_TESTING_ENABLE_ALL_FEATURE_FLAGS=true` makes every flag read as enabled (except `NewRepoMVCCBackend` and `MVCCMigration`).
- Suite-level env switches in the Makefile: `test-with-mvcc` (`GITALY_TEST_WITH_MVCC`), `test-with-git-master`, `test-with-git-prev`, `test-with-sha256`, `test-with-praefect`. `make test` -> `test-go`.
- Go toolchain: `go.mod` says `go 1.26.0`, module path `gitlab.com/gitlab-org/gitaly/v19`. Tests also need the bundled Git builds the Makefile prepares (`prepare-tests`), so a full `make test` needs the Makefile toolchain; a single package test is cheaper.

### Helpers that matter (for Sundown's tools)
1. `featureflag.NewFeatureFlag` and the `ff_*.go` convention (what the Scout parses).
2. `testhelper.NewFeatureSets(...).Run(...)` (what the Surgeon must edit when a flag is removed).
3. `featureflag.ContextWithFeatureFlag(...)` (direct forcing).
4. `testhelper.EnabledOrDisabledFlag(...)`.
5. `testhelper.Context(t)` (explicit-flag panic and the pinned flags; a removed flag must also be deleted here if it is pinned).

### Flag inventory
22 flags. Only 4 are on-by-default (Scout will see few candidates, which is fine):

| Flag | File | Default | Target ver. | Added to repo | Non-test use sites | Test use sites |
|---|---|---|---|---|---|---|
| `gpg_signing` (GPGSigning) | ff_gitaly_gpg_signing.go | **true** | v16.2.0 | 2023-06-20 | 2 (`internal/git/localrepo/commit.go:169,198`) | many (commit_test, squash_test, rebase_test, rebase_to_ref_test, get_commit_signatures_test, mvcc/integration_test) |
| `mailmap_options` (MailmapOptions) | ff_mailmap_options.go | **true** | v16.2.0 | 2023-07-18 | 2 (`internal/git/catfile/object_reader.go:100`, `internal/git/gitpipe/catfile_info.go:230`) | several, and randomised in `testhelper.Context` |
| `ref_iterator` (RefIterator) | ff_ref_iterator.go | **true** | v18.3.0 | 2025-07-16 | **1** (`internal/gitaly/service/ref/find_local_branches.go:87`) | **1** (`find_local_branches_test.go:24`) |
| `rebase_with_replay` | ff_rebase_with_replay.go | **true** | v19.6 | 2026-10-21 | 1 (`internal/git/localrepo/rebase.go:141`) | rebase tests |

The other 18 are default false (bundle_generation, bundle_uri, burdenmonitor_track_commands, diff_blobs_diff_pairs, fetch_source_branch_*, find_commit_ambiguous_error, git_master, log_git_traces, ls_refs_pipeline_ref_instrumentation, mvcc_migration, praefect_post_receive_signal, praefect_serialized_write, proactive_auth, receive_pack_stats, receive_pack_trace2_hook, reference_backend, spawn_helper).

### Candidate stale on-by-default flags (Gitaly, 4 of 4, ranked)
1. `ref_iterator`. Best. ~17 months on-by-default, 1 production branch, 1 test. Details below.
2. `gpg_signing`. ~3.5 years old, but wide test footprint (5+ test files, mvcc integration tests force it off). Good Court/Surgeon stress test, bad first one.
3. `mailmap_options`. ~3.4 years old, but injected randomly in `testhelper.Context` so removal touches the shared helper and many tests.
4. `rebase_with_replay`. Only 2 months old and still being edited today (last touched 2026-12-18). Not stale; a Court should arguably refuse it.

Caveat: the repo has only 4 on-by-default flags and 2 are very broad, so the "5 to 10 candidates" ask cannot be met for Gitaly. The list above is complete.

### Suggestion for T7 (by hand): `ref_iterator`
- Flag: `RefIterator`, `ff_ref_iterator.go`, on-by-default since 2025-07-16 (v18.3.0).
- Single gate at `internal/gitaly/service/ref/find_local_branches.go:87`: `if featureflag.RefIterator.IsEnabled(ctx) { ... s.findRefsWithIterator(...) ... }`, with the else path using `s.findRefs(...)`. Removing the flag means: delete the flag file, always take the iterator branch, delete the old branch from that one function. `s.findRefs` itself must stay: other RPCs still use it (`find_all_branches.go:62`, `find_all_remote_branches.go:47`, `list_refs.go:77`, `util.go:426`).
- Test: `find_local_branches_test.go:24` uses `testhelper.NewFeatureSets(featureflag.RefIterator).Run(t, testFindLocalBranches)`. After removal it becomes a plain test that expects the iterator behaviour (needs a look at any `EnabledOrDisabledFlag` branches inside).
- No pins in `testhelper.Context`. Blast radius is 3 files plus the flag file.
- `go build ./...` is the T7 done check; `go test ./internal/gitaly/service/ref/...` is a cheap behaviour check.
- Risk: none that I saw. Not mentioned in docs.
- Hand-made note: this removal is a legitimate upstream-style change (the project's own rollout issue is https://gitlab.com/gitlab-org/gitaly/-/issues/6839), but T7 must stay on the Sundown fork. Do not open anything upstream.

---

## C9: Mattermost server

### Where flags are defined
- Single struct `FeatureFlags` in `server/public/model/feature_flags.go` (fields are exported bools, plus `TestFeature string`). Defaults are set in `func (f *FeatureFlags) SetDefaults()` in the same file. **On-by-default = `f.X = true` in SetDefaults.** The struct is embedded in `model.Config` as `FeatureFlags`.
- Comments: flags meant to be deleted carry `// FEATURE_FLAG_REMOVAL: <Name> - Remove this when ... GA`. Not every flag has the tag (many true flags have no tag, which is a Scout signal not to trust the tag alone).
- Dependencies are encoded in helper methods: `IsChannelPermissionPoliciesEnabled()`, `IsPolicySimulationEnabled()`, `IsChannelAttributesRequiredEnabled()` (umbrella + sub-flag). `isValid()` rejects `AppsEnabled`.
- Retired flags are forced off by `fixRetiredFeatureFlags` in `server/config/utils.go`.
- Env override: `MM_FEATUREFLAGS_<UPPERCASENAME>=true|false` (e.g. `MM_FEATUREFLAGS_POSTATTRIBUTES`). Env overrides win over config writes, and a few tests already assert this (`post_property_values_test.go`, `global_attribute_listing_test.go`).
- Server code reads `cfg.FeatureFlags.X` (e.g. `ps.Config().FeatureFlags.EnableMattermostEntry`) or the `Is...Enabled()` helpers. Client sync: `config/client.go` sends all flags via `FeatureFlags.ToMap()` (reflection, bool or string).
- Web app and e2e mirror: `e2e-tests/playwright/lib/src/server/default_feature_flags.ts` is **generated** from SetDefaults by `make default-feature-flags` (runs `server/scripts/default_feature_flags_generator`). Web-app code (TypeScript, `webapp/channels/src/...`) also reads many flags. This matters for the Sundown "held rule for web-app flags": a flag whose name appears under `webapp/` should be held rather than auto-removed.
- Hard rule in `server/AGENTS.md`: a flag check inside an `Init*` route-registration runs once at startup, so tests must set those flags via `SetupConfig`, while flags read in handlers can be changed with `th.App.UpdateConfig`. Also never run `go mod tidy` (use `make modules-tidy`), and build needs `make setup-go-work` (creates the gitignored `go.work`).

### How tests set a flag on or off
- App-level tests: `th.App.UpdateConfig(func(cfg *model.Config){ cfg.FeatureFlags.X = true })` (110 test files touch FeatureFlags this way).
- api4 tests: `SetupConfig(t, func(cfg *model.Config){ cfg.FeatureFlags.X = ... })` for route-gating flags.
- Env: `t.Setenv("MM_FEATUREFLAGS_X", "true")` (used in a few places).
- Store layer: `sqlstore/testpool.go:40` builds `&model.FeatureFlags{CJKSearch: true}`.
- There are no table-driven "run with flag both ways" helpers like Gitaly's FeatureSets; each test toggles the config itself.

### What the server tests need
- Go (module `server/go.mod`, plus `server/public/go.mod` via `go.work`).
- **PostgreSQL** (the only supported SQL driver now). Default DSN in `channels/store/storetest/settings.go`: `postgres://mmuser:mostest_password@localhost:5432/mattermost_test?sslmode=disable&connect_timeout=10`. `make start-docker` (config.mk `ENABLED_DOCKER_SERVICES ?= postgres inbucket redis prometheus grafana loki otel-collector`) starts it. Other backing services (MinIO, Azurite, LDAP, Inbucket) are reached through `CI_*_HOST` / `CI_*_PORT` env vars, defaulting to localhost. The test pool creates temp databases.
- Make targets: `make test-server` (`test-server-pre` -> `check-prereqs-enterprise start-docker gotestsum golang-versions`), `test-server-race`, `test-server-ee`. Running one package directly is cheaper, e.g. `go test ./channels/app/ -run TestX` with Postgres up. Enterprise packages are not in the public repo (`BUILD_ENTERPRISE_READY`).
- AGENTS.md: do not `t.Skip` when services are missing; follow the `CI_*` pattern.
- For the Sundown "standby Go repo" path (C9 fallback), a Postgres in Docker plus `go build ./...` in `server/` is the minimum. `go vet`/build needs no DB.

### Candidates: stale on-by-default flags (Mattermost, ranked by age)
"true-since" = first commit adding `f.X = true`. Non-test refs counted in Go only (excluding `feature_flags.go`); web-app use noted where found. This is a quick grep, not a full audit.

| # | Flag | true-since | Go non-test refs | Go test refs | Removal tag | Notes |
|---|---|---|---|---|---|---|
| 1 | `NotificationMonitoring` | 2024-04-18 | **0** | 0 | no | Dead on the server. Only in e2e default_feature_flags.ts, a test fixture `testdata/support_packet/sanitized_config.json` (value false there), and a Playwright page object. Oldest. Best "easy removal" candidate; the fixture hint makes it a good Court/boundary test. |
| 2 | `EnableMattermostEntry` | 2025-09-10 | 1 (`channels/app/platform/license.go:121`) | 0 | no | Also read in web app (`enterprise_edition_left_panel.tsx`), so web-app hold rule applies. |
| 3 | `ContentFlagging` | 2025-11-04 | 2 (`config/client.go:300`, app) | 0 | no | Also in web app (`admin_definition.tsx`). Held. |
| 4 | `BurnOnRead` | 2025-12-18 | 7 | 19 | no | Wider behaviour, one year old. |
| 5 | `AutoTranslation` | 2026-02-16 | 2 | 0 | yes | Tagged "Remove this when MVP is to be released", about 10 months. |
| 6 | `ClassificationMarkings` | 2026-05-28 | 1 | 22 | no | |
| 7 | `CJKSearch` | 2026-06-12 | 1 (`channels/store/sqlstore/post_store.go:2393`) plus the testpool | 0 | no | One server gate; `testpool.go:40` pins it. |
| 8 | `ClusterGracefulDrain` | 2026-07-13 | **0 in Go** | test `api4/shutdown_drain_test.go` exists but does not reference the flag by name | no | Not read anywhere in Go grep; likely read via another path. Verify before trusting. |
| 9 | `MmBlocksEnabled` | 2026-06-29 | 17 | 20 | no | Wide. Not a first pick. |
| 10 | `PropertyFieldRank` | 2026-06-30 | 1 | 6 | yes | |

Not stale (true since Oct to Dec 2026, mostly under 3 months): ChannelPermissionActions, PostAttributes, SamlResponseXMLLimits, WebSocketFrameLimits, ContentTypeHeaderLimit, HealthDashboard, PropertyFieldPermissionsV3, ChannelAttributes, OpenIdAttributeSync, ResourceAttributesInPolicies, PropertyFieldGraph. A sane age rule (for example 6+ months) would exclude them.

Other on-by-default flags (skipped, mid-age): AttributeValueMasking, PermissionPolicies, TeamMembershipAccessControl, ChannelPermissionPolicies, PolicySimulation (all June to Aug 2026, access-control cluster that depends on each other, so removal of one needs care), SessionAttributes, EnableMFIPluginSignaturePublicKey.

### Suggestion for T14 (Mattermost)
`CJKSearch` is the cleanest Go-only gate with real behaviour (one non-test use at `post_store.go:2393` plus the pin in `testpool.go`), though it needs Postgres for store tests. `NotificationMonitoring` is the cleanest zero-risk first run (no Go refs), but then the "behaviour" check has nothing to exercise, so it would only test the build and boundary checks. I'd use `NotificationMonitoring` as the dry run and `CJKSearch` as the demo.

---

## Gotchas for Sundown's design
- Gitaly: after removing a flag, `testhelper.NewFeatureSets(flag)` calls must be rewritten to plain tests, and an explicit-flag panic can appear if any other site still checks the flag. Court "behaviour" check = run the touched package tests.
- Gitaly: do not remove flags pinned inside `testhelper.Context` without editing it (MailmapOptions, GitMaster, LogGitTraces...).
- Mattermost: the e2e `default_feature_flags.ts` is generated by `make default-feature-flags`, so the Surgeon should run the generator, not hand edit; the `sanitized_config.json` fixture also lists flags by name.
- Mattermost: env var overrides (`MM_FEATUREFLAGS_*`) can silently beat test config; tests that set flags clean the env first.
- Both repos were last committed 2026-12-18, so "stale" must use the age of the flag itself, not repo activity.
