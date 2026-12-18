# Decisions log

## 2026-12-19 Day-1 checks (docs reading only, nothing installed yet)

### C1: Does `tirion --prompt` run headless with approvals off and print a session id? (answer from docs, not yet tested)
Source: https://www.tirioncode.com/docs/automation/
- `tirion --prompt "..."` (short `-p`) runs one prompt, no interactive session, exits when done.
- `--prompt-permission-mode fail-on-ask` refuses every would-be approval and exits 1 (nothing ever waits for a person).
- `--format result-json` prints one JSON object at the end with `final_text`, `outcome`, `session_id`, `usage` (cost). `--format jsonl` streams events.
- `--timeout <seconds>` caps a run (exit 143 on expiry). `--cd <dir>` sets the folder. `--access <level>` sets the Access level. `-o <file>` writes the final answer.
- Exit codes: 0 done, 1 stopped/failed, 2 malformed, 3 unknown name/session id, 75 provider connection lost (safe to rerun), 130/143 signal/timeout.
- Provider key in CI: env var named on the Provider profile in `$TIRION_HOME/config/user-settings.toml` (or `TIRION_SETTINGS_PATH`).
- Status: matches the plan. To confirm by running it in T2/T3.

### C2: Resume a session by id after the process is killed? (docs say yes, not yet tested)
- Sessions are saved on disk and run in Tirion's background service. A later run passes the session id to `--resume`. Unknown id gives exit 3.
- Sessions inactive for 30 days are deleted (not a problem for this hackathon).
- Status: to be proven by the T3 kill test.

### C7: Is "Vortex" a real Tirion mode?
- Yes. Vortex is Tirion's SonarQube Cloud / Server integration (docs: /docs/vortex/). Off until a workspace is connected to a SonarQube project. It checks coding guidelines before edits, dependencies for vulnerabilities, and runs agentic analysis after a task. Keep it in the pitch, described this way (not as a separate mode).

### Install facts (Tirion)
- Native Windows x86_64 build exists, so Tirion can run on Windows or in WSL. Installer (official): Windows `install.ps1`, Linux `install.sh` at https://github.com/tirioncode/tirion. Options `--no-app` / `-NoApp` install the terminal app only; `--dry-run` shows what it would do. Check with `tirion doctor`.
- NOT installed yet: waiting for Akshansh's approval.

### Environment findings (T1 start)
- Windows: Node 22.15.0 (plan wants 22.18+), Git 2.50.1, gh 2.103.3, Docker 29.9.2, ffmpeg present. Missing: Go, Tirion, asciinema.
- WSL Ubuntu 26.04: git only; missing Node, Go, gh, staticcheck, asciinema, agg, ffmpeg.
- Project folder is `C:\Coding Shuttle\Sundown` (Akshansh's instruction), not `~/nightshift` as in the plan.

## T1 result (2026-12-19)
- Installed on Windows (approved by Akshansh): Tirion 0.5.0.983 (terminal app, official installer), Go 1.27.5, Node 22.24.0 (upgrade from 22.15), staticcheck 2026.2.2 (go install). Docker Desktop started; `docker ps` works.
- Done check: `node -v` v22.24.0, `go version` go1.27.5, `tirion --version` 0.5.0.983, `docker ps` OK. Run from Windows PowerShell, not WSL (project lives in C:\Coding Shuttle\Sundown).
- Not yet installed: asciinema and agg (Linux tools, needed only for terminal clips; install in WSL later when first clip is recorded, with approval). ffmpeg is already on Windows.
- Tirion provider sign-in pending (handled by Akshansh in a separate thread). `tirion doctor`: provider not configured.
- winget needed a `winget source update` before the Node upgrade would download.
