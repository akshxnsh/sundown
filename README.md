# Sundown: stale feature flag removal, overnight

Sundown removes stale feature flags from real Go code overnight and opens one pull request per flag for a person to review in the morning. It never merges, never touches upstream, and every pull request is locked until the SonarQube quality gate passes.

> Work in progress for the WeMakeDevs Night Shift hackathon. Full README (agents, run steps, `make plug-test`) lands before submission.

## Built with
1. **Tirion** (by Sonar) is the main tool that writes Sundown's code: every source file and every code change is made with `tirion --prompt`. Every prompt and reply is logged in `docs/tirion-log/`.
2. **Claude Code** (secondary tool) wrote the prompts that drive Tirion, ran shell commands, and wrote docs and config. It wrote no Sundown source code except where logged in `docs/decisions.md`.
3. **Omega** (`@future-agi/omega-*`) runs the agent crew, durable runs and schedule.
4. **SonarQube Cloud** checks every change and gates every pull request.
