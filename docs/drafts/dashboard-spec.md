# Dashboard spec (static Morning Report page)

Goal: one page a judge can read in 30 seconds, built from `runs/<date>/log.jsonl` and nothing else. Timebox: 3 hours on Dec 21, from the Dec 20 trial log. If time runs short, ship the Markdown report plus the timeline only.

## Constraints

- **Static HTML only.** One generated file per night (`runs/<date>/report.html`), inline CSS and JS, no server, no database, no network calls, no CDN. An `index.html` lists past nights. Published on GitHub Pages. Must still work when opened from disk.
- **Honest by construction.** Every number on the page comes from a log field. Each tile and card carries a "log lines a to b" link. If a number can't be tied to the log, the generator omits it and prints a warning. A **SAMPLE** banner shows if the input is a sample log.
- No secrets: the generator strips tokens and absolute paths.

## Layout, top to bottom

1. **Headline line.** "Overnight: N pull requests ready, N dead lines removed, N held, N failed. Run time. First and last log timestamps." Same sentence as the Markdown report.
2. **What went wrong panel.** Directly under the headline, not collapsed. Timestamped entries: crash and restart gap, each send-back with its SonarQube issue key or failing test, failures, anything Sundown got wrong. Required: if there were none, it lists what was riskiest instead.
3. **Summary tiles.** Ready, dead lines removed, held, failed, send-backs, run time, Tirion usage/cost as logged.
4. **Night timeline (the video shot).** A horizontal bar for the whole run, one segment per flag, coloured ready (green), held (amber), failed (red). The crash and restart show as a hatched gap labelled with its length and "N steps skipped on resume". Hover or tap a segment for the flag name, retries and log range. Colours never carry meaning alone: each segment also has a letter or icon (R, H, F).
5. **Sunset notice cards,** one per ready flag: flag name, language adapter (Go or TypeScript), "on for everyone since", call sites and files removed, tests kept, SonarQube gate result, number of send-backs, links to the pull request and the log lines. A one-line plain-English note, e.g. "Gate green on the first try."
6. **Held and failed tables,** with the specific reason and evidence link.
7. **SonarQube strip.** Gate results per pull request, issues introduced and fixed, link to the project.
8. **Tonight's queue.**

## Data it reads (from the run log)

Per flag: `flag`, `adapter`, `status` (ready, held, failed), step start and end times, `sendbacks[]` (reason, issue keys), `diff` stats, `gate` result, `pr_url`, log line ranges. Run level: start and end, restarts with gap and skipped steps, usage. The generator fails loudly on a missing field.

## Fun, within reason

Sunset theme: a gradient sky that gets darker toward the morning end of the timeline, a short summary line in plain English at the top ("Slept well. Two flags were stubborn."), and flag names written as "sunset notices." Never joke about a failure in the What went wrong panel; the failures stay factual.

## Accessibility and check

Works at a laptop width and on a phone, readable in light and dark, keyboard focusable segments, contrast checked. The generator has a test that feeds the trial log and the SAMPLE log and compares every number on the page with the log.

Related: [`morning-report-sample.md`](morning-report-sample.md).
