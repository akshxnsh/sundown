# For the morning (things only Akshansh can do)

1. **SonarQube on `sundown-grafana` shows no analysis at all** (0 analyses, main has none; PR #1 is listed but has no gate result). Automatic analysis seems unable to analyse this very large repo. Court correctly held the flag with "SonarQube result unavailable" (PR https://github.com/akshxnsh/sundown-grafana/pull/1). Options: (a) in SonarQube Cloud, check the project's Administration > Analysis Method and the activity log for the error and try restricting scope with `sonar.exclusions`/inclusions to `pkg/**` and `packages/grafana-data/**` (Automatic analysis settings); (b) switch the project to CI-based analysis: needs a `SONAR_TOKEN` repo secret on `sundown-grafana` and a small GitHub Actions workflow (I can write the workflow once the secret exists). `sundown-mattermost` analyses `master` but has 0 PRs yet; same check needed.
2. **Branch protection** on `main` of `sundown-grafana` and `sundown-mattermost`: require the SonarQube status check once it reports on PRs (needs the check name from a real PR).
3. **OBS clips**: V1 (before/after diff in PR #1, a Grafana diff of 1 Go file) and V6; asciinema terminal clips (V2 Tirion fixing SonarQube issues, etc.) need a real terminal session; my headless attempt recorded nothing.
4. **Merge** nothing: Sundown never merges. PR #1 stays open for you.

## Added later today
5. **README**: written by Tirion (Claude Code listed as the secondary tool). One TODO on line 94: add the exact model name Tirion uses before submitting.
6. **Clip-ready moments** (for the clips thread): the Grafana PR https://github.com/akshxnsh/sundown-grafana/pull/4 (a real flag removed, with Court's checks in the PR body); `node scripts/plug-test.mjs` printing PASS and `docker run --rm sundown-judge`; Morning Report at `runs/report-trial02/index.html`.
