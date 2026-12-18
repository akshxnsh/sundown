# Demo video script (target 2:55, hard limit 3:00)

Follows PLAN.md V1-V10. Voice-over lines are drafts; keep them short. Never show `.env`, tokens or sign-in screens. Never stage a fake failure: if no natural red gate occurs, show a real Court leftovers send-back.

| Time | Clip | On screen | Voice-over (draft) |
| --- | --- | --- | --- |
| 0:00-0:15 | V1 | Before/after diff of one real Grafana flag removal: one Go file and one TypeScript file in the same night. Title card: "Sundown: stale feature flags, removed overnight." | "Every release leaves feature flags behind. Once a flag is on for everyone, the switch and the old path are dead code. Sundown removes them while you sleep." |
| 0:15-0:35 | V2 + V3 inset | Terminal: Tirion writing part of Court's SonarQube check; Tirion flags an issue and fixes it. Inset: SonarQube Cloud page, issues found and fixed, gate green. | "Sundown is written by Tirion. Here Tirion builds Court's gate check, catches an issue, and fixes it. SonarQube stays green on main." |
| 0:35-1:00 | V4 | Omega schedule starts the crew at 11 PM; Scout's queue with evidence; log filling with timestamps and handoffs. | "At 11 PM Omega's schedule starts the crew. Scout reads each flag's issue and the repo's own rule through a per-repo adapter, so Go and TypeScript run the same way, and queues it with evidence, or holds it with a reason." |
| 1:00-1:40 | V5 + V6 | One flag's trip: Surgeon (Tirion), Test Medic, Court's checks. Then the pull request: SonarQube gate red, merge button locked, send-back to Surgeon with issue keys, then green. | "Surgeon removes the flag through Tirion. Test Medic fixes tests only. Court checks boundaries, build, behaviour and leftovers. SonarQube says no, Court sends it back with the issue keys, and the second try passes. GitHub keeps merge locked until it's green." |
| 1:40-2:20 | V7 | Kill the process mid-Surgeon (recorded on a separate short run). Restart. Log shows "skip prepare", then "resume tirion_edit" with the same Tirion session id. | "Now pull the plug mid-edit. On restart Omega skips the finished steps, and Tirion resumes the same half-done session. Nothing is redone." |
| 2:20-2:45 | V8 + V9 | Morning Report: timeline with the restart gap, tiles, cards, "What went wrong". PR list with locked merge buttons. First and last log timestamps of the 6-hour run. | "In the morning: one pull request per flag, a report that admits what went wrong, and a log that shows the run was unattended for over six hours." |
| 2:45-2:55 | V10 | Title card: repo link and SonarQube link. | "Sundown. Built with Tirion, run by Omega, gated by SonarQube." |

## Rules checklist (miss one and Sundown isn't judged)

- [ ] Tirion building the project (V2)
- [ ] The agents at work, handoffs visible in the log (V4, V5)
- [ ] The pull-the-plug test: kill, restart, finished steps not redone (V7)
- [ ] Tirion, Omega and SonarQube all visible
- [ ] 3 minutes or less

## Points shots

- [ ] Chore visible in first 10 seconds
- [ ] SonarQube issue found and fixed
- [ ] Red gate, back to Tirion, green, merge locked until then
- [ ] Tirion resuming the same session after the kill
- [ ] First and last log timestamps of the 6-hour run
- [ ] Morning Report dashboard
- [ ] Repo and SonarQube links at the end

## Recording notes

- Each clip should be at least 2x longer than its slot. Terminal clips: asciinema, rendered with `agg` and `ffmpeg`. Browser clips (V1, V3, V6, V8, V9): OBS, started and stopped by Akshansh.
- Enlarge terminal font before recording; hide secrets.
- V7 comes from a separate short run, never the official 6-hour run.
- TODO: swap in the real numbers from the official night for the V8/V9 voice-over (pull requests ready, dead lines removed, run time).
