# Notes for the Tirion and Omega feedback form

Honest notes from what we hit so far (Dec 18 to 19). Update at T22 with anything from the Dec 20 trial and the official night. Source: `docs/decisions.md`, `docs/tirion-log/`.

## Tirion (0.5.0.983)

**What worked well**
- `tirion --prompt ... --prompt-permission-mode fail-on-ask --format result-json --timeout N` ran headless with no approval waits, edited files, exited 0 and printed `session_id`, `outcome`, `final_text` and `usage`. Exactly what an unattended agent needs.
- With `--format jsonl`, the session id arrives in the first event (`stream_header`), so we can save it before the work ends.
- Resume works: we hard-killed a headless run after 2 of 6 files, then `tirion --resume <session_id>` continued the same session, kept the finished files and created the missing ones. Tirion's background service surviving the kill is what makes this possible.
- Native Windows build exists and worked, and `--prompt @file` avoids Windows quoting problems on long prompts.
- Docs (automation, exit codes such as 75 for a lost provider connection) were accurate.

**Rough edges**
- **A resumed run can exit 1 with empty `final_text` even though the work was finished.** We now never trust the exit code or final text, and verify by diff and tests. A clearer outcome status on resume would help.
- **The provider stream dropped on longer tasks on the Claude plan (`claude_code` provider).** Several runs failed about a minute in with "provider stream failed: Claude Code stopped before it answered; gave up after 5 reconnect attempts", again with exit 1 and empty output. Short, single-purpose prompts were fine. We designed around it (short steps, retry with `--resume`), but it needs a retry-friendly signal.
- First-run setup: the provider has to be configured before `tirion doctor` passes, and the sign-in is interactive, so it can't be done by an unattended script.
- The docs don't say what happens to usage limits mid-run on the Pro plan. We hit our plan's limit during the build (Dec 19) and the headless run just stopped. A distinct exit code for "plan limit reached" would help.

**Installer and network.** We used the official installer (`install.ps1` on Windows, `install.sh` on Linux, from `github.com/tirioncode/tirion`, with `--no-app` / `-NoApp` for the terminal app only and `--dry-run` to preview). Please list in the docs the exact hosts the installer and Tirion contact (download hosts, the model provider, and any telemetry or update checks), and how to turn telemetry off, so locked-down networks and cloud sandboxes can allow them. TODO before submitting: confirm the hosts by reading the installer script and observing the traffic, and replace this paragraph with the real list. We couldn't run Tirion in a cloud sandbox because it needs an interactive Claude sign-in, so a documented non-interactive sign-in for CI would be valuable.

## Omega (`@future-agi/omega-*`)

**What worked well**
- Durable runs (`DurableRunController`, `FileDurableRunStore`, `DurableRunWorker`) matched the docs. Our kill-and-resume spike passed and finished steps were not repeated.
- Recipe 52 (supervising CLI subagents) and recipe 39 (checkpointed workflow with a SIGKILL) were exactly the models we needed.

**Rough edges**
- **Omega's README says Windows support is partial (CI runs only subagent tests there). In our spike it worked natively on Windows**, so the README may be too cautious, or the gap is in areas we didn't touch. We'd suggest saying which features were verified on Windows.
- Some docs pages still import `@omega/core`, while the README warns never to install `@omega/*` (an unrelated package). The correct name is `@future-agi/omega-core`. This is easy to get wrong when copy-pasting.
- Ubuntu 26.04 restricts unprivileged user namespaces, which Omega's shell sandbox may need. A note on this in the docs would save time.
- TODO at T22: add anything from `defineCrew` field names, scheduling, budgets, and the Dec 20 trial night.

## Suggestions in one line each

1. Tirion: distinct exit codes for "provider stream dropped" and "plan limit reached", and a non-empty result on a finished resume.
2. Tirion: a documented list of network hosts and a telemetry opt-out.
3. Omega: a Windows support table by feature, and consistent package names across all docs.
