# Social post drafts

Rules from the hackathon page: say it is for Night Shift and tag Sonar, Future AGI and WeMakeDevs. Attach the demo video clip. Replace TODOs with real numbers from the official night before posting. Post before the Dec 23 close.

## X post (under 280 characters, keep the video attached)

> Built Sundown for #NightShift: agents that remove stale feature flags from real Go + TypeScript code (Grafana, Mattermost) overnight and open one PR per flag. Built with Tirion, run by Omega, gated by SonarQube. Overnight: TODO PRs, TODO dead lines gone.
> @SonarSource @FutureAGI_ @WeMakeDevs
> Demo + repo: TODO link

Alternate (pull-the-plug angle):

> I pulled the plug on my overnight agents mid-edit. They restarted, skipped finished steps, and Tirion resumed the same half-done session. Sundown for #NightShift: stale flag removal, SonarQube-gated PRs. @SonarSource @FutureAGI_ @WeMakeDevs TODO link

## LinkedIn post

Tag the company pages: **Sonar**, **Future AGI**, **WeMakeDevs** (use the LinkedIn mention picker, which needs the page to be selected when typing @).

> I built Sundown for the WeMakeDevs Night Shift hackathon.
>
> The chore: stale feature flags. Once a flag has been on for everyone, the switch and the old path are dead code, and nobody goes back to delete them. Sundown does it overnight on real Go and TypeScript code (Grafana and Mattermost forks) and opens one pull request per flag for a person to review in the morning.
>
> How it works:
> - Five agents on Omega (Future AGI): Scout, Surgeon, Test Medic, Court, Night Editor.
> - Tirion (Sonar) writes the code, both Sundown itself and every flag removal.
> - Every pull request is locked until the SonarQube Cloud quality gate passes. If it fails, Court sends the flag back with the issue keys.
> - It never merges and never touches upstream. The core is stack-agnostic: Go and TypeScript ship as small adapters.
- Models only judge (reading an issue, writing send-back reasons). Every verdict is a build, a test or the SonarQube gate.
>
> And I pulled the plug on it mid-edit: on restart, finished steps were skipped and Tirion resumed the same half-done session.
>
> Overnight run: TODO PRs ready, TODO dead lines removed, TODO hours unattended, and a Morning Report that says what went wrong.
>
> Demo video and repo: TODO link
>
> Sonar, Future AGI, WeMakeDevs  #NightShift

## Pre-post checklist

- [ ] Real numbers filled in and checked against the Morning Report
- [ ] Video attached (3 min or less)
- [ ] All three tags present on both posts
- [ ] Repo link public, no secrets visible in screenshots
