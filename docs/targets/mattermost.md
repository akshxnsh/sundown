# Mattermost target dossier

Fork: `akshxnsh/sundown-mattermost` (SonarQube key `akshxnsh_sundown-mattermost`). Research only. Nothing was committed. Measured on a 4-core, 15 GB Linux container, Dec 18 2026.

## How flags work

- Definition: struct fields and `SetDefaults()` in `server/public/model/feature_flags.go`. "On by default" means a line `f.X = true` in `SetDefaults`: 28 flags.
- Removal marker: comments starting `FEATURE_FLAG_REMOVAL:` (also on kill switches such as `OpenIdAttributeSync`).
- Server read sites: `Config().FeatureFlags.X`, `a.Config().FeatureFlags.X`, a few helper methods (`IsChannelPermissionPoliciesEnabled()` etc.). Tests force a flag with `th.App.UpdateConfig(func(cfg *model.Config) { cfg.FeatureFlags.X = true })`.
- Web app read sites: `useGetFeatureFlagValue('X') === 'true'` (value is a string) or `it.configIsTrue('FeatureFlags', 'X')` in the admin console. Tests build a fake config `{FeatureFlags: {X: true}}`.
- Files to touch on removal besides the field and `SetDefaults`:
  - `server/channels/app/platform/testdata/support_packet/sanitized_config.json` (lists every flag; hand edit, also verify the test that reads it).
  - `e2e-tests/playwright/lib/src/server/default_feature_flags.ts`.
  - `webapp/platform/types/src/config.ts` (the `FeatureFlags` type).
  - `server/public/model/feature_flags_test.go` (asserts defaults, for example lines 101, 117).
  - Release notes under `docs/main/product-overview/` mention some flags; leave them.
- No generator was found for these. Edits are by hand.

## Running server tests with only Postgres in Docker

Works. Steps used:

1. `docker run -d -p 5432:5432 -e POSTGRES_USER=mmuser -e POSTGRES_PASSWORD=mostest_password -e POSTGRES_DB=mattermost_test -v $PWD/server/build/docker/postgres.conf:/etc/postgresql/postgresql.conf postgres:15 -c config_file=/etc/postgresql/postgresql.conf` (8 s including the pull; ready in about 6 s more). This matches `server/build/docker-compose.common.yml`.
2. In `server/`: `go work init && go work use . ./public`. This is what `make setup-go-work` does. Without it the server package fails to build against the older published `public` module.
3. `go test ./channels/app/platform/ -run FrameLimit -count=1`.

| Run | Time |
| --- | --- |
| First test run, cold (module downloads and compile) | 50 s (failed: no go.work), then 27 s |
| `WebSocketFrameLimits` tests (`channels/app/platform`) | 27 s cold, 3.4 s warm |
| `EnableMFIPluginSignaturePublicKey` tests (`channels/app`, `-run TestVerifyPlugin`) | 41 s including new downloads |
| `PropertyFieldRank` gate test (`channels/app`) | 5.4 s warm |

The default DSN in `server/channels/store/storetest/settings.go` already points at `mmuser:mostest_password@localhost:5432/mattermost_test`, so no env var is needed. No Elasticsearch, MinIO, Redis or LDAP were needed for these tests. The `-run` filter matters: the whole `channels/app` package takes many minutes. Docker was available in this container with `dockerd` started by hand; on the user's Windows machine it needs WSL2 Docker.

The go.work file and the container are throwaway.

## Candidate flags (all on by default)

| Flag | Lang | Marked for removal | Server read sites (non-test) | Tests that force it | Other files | Difficulty |
| --- | --- | --- | --- | --- | --- | --- |
| `ContentTypeHeaderLimit` | Go | kill switch | `server/channels/app/server.go:1162` (helper `contentTypeHeaderLimitEnabled`; its callers need checking) | none | `sanitized_config.json`, e2e flags | Easy |
| `WebSocketFrameLimits` | Go | kill switch | `server/channels/app/platform/web_conn.go:607` (log text at 708 mentions the flag) | `web_conn_frame_limits_test.go:515-517`, `web_conn_frame_bench_test.go:20` | `sanitized_config.json`, e2e flags | Easy (tests ran 3.4 s warm) |
| `EnableMFIPluginSignaturePublicKey` | Go | no | `server/channels/app/plugin_signature.go:106` | `plugin_signature_test.go:184-211` | `sanitized_config.json` | Easy |
| `CJKSearch` | Go | no | `server/channels/store/sqlstore/post_store.go:2393` via `getFeatureFlags()` | `store_test.go:202`, `testpool.go:40` set it on | `sanitized_config.json` | Medium (store tests need Postgres; the helper that injects it must be reworked) |
| `ResourceAttributesInPolicies` | Go | yes | `server/channels/app/access_control.go:64` | `access_control_test.go:6399-6486`, `api4/access_control_test.go:4317-4382`, `feature_flags_test.go:117` | `sanitized_config.json` | Medium (a kept-forever "doesn't gate evaluation" comment; false-case tests to delete) |
| `PropertyFieldRank` | Go + TS | yes | Go: `app/property_field.go:228`. TS: `user_properties_type_menu.tsx:32` | `property_field_test.go:1296,1513,2530`, `api4/properties_test.go:2983,4611`, `api4/custom_profile_attributes_test.go:372`, `user_properties_type_menu.test.tsx:178,189` | `webapp/platform/types/src/config.ts`, e2e flags | Medium to hard; TS side is held by plan rule |
| `OpenIdAttributeSync` | Go + TS | yes (kill switch) | Go: `app/oauth_attribute_sync.go:30`, `app/server.go:468`. TS: `admin_definition.tsx:6100`, `use_external_source_availability.ts:27` | `oauth_attribute_sync_test.go:46,178`, 3 admin console tests | i18n string in `server/i18n/en.json:11782` mentions the switch | Hard |

`SamlResponseXMLLimits` has no read site at all outside `feature_flags.go`, test data and e2e defaults. It is a dead flag; removal would be trivial but proves nothing, so Scout should rank it low.

## Plan rule on web-app flags

Flags the web app reads (`PropertyFieldRank`, `OpenIdAttributeSync`) are held for a person under the plan's rule, unless the TS adapter is configured for Mattermost. That keeps Mattermost to the server Go adapter for the demo.
