# Miro: plan to win the Night Shift hackathon

Handoff document for whoever implements this. Read "Ground rules" first.

## Deadline and scoring

Submissions close **Wed Dec 23, 11:59 PM IST**. Hacking is already underway, so work in the order below.

Finalists are scored out of 100:

| Points | Criterion | What judges look for |
|---|---|---|
| 25 | Tirion + SonarQube (Sonar) | Tirion central to the build, Sonar issues found and fixed visibly, quality gate passing on real code |
| 25 | Omega (Future AGI) | Agents with clear roles that hand work to each other, resume with no repeated work, a long unattended run with a readable log |
| 20 | The two tools working together | Good: built with Tirion, runs on Omega. Better: agents read SonarQube results and act. Best: every code change goes through Tirion and nothing merges until Sonar passes. Also the tie-break |
| 20 | Would a real team leave this running? (WeMakeDevs) | Real chore, trustworthy work |
| 10 | Demo video, 3 minutes or less | Shows Tirion building it, agents working, the pull-the-plug test |

Bonuses: best Morning Report (AirPods; judged on being clear, useful and honest about what went wrong), best social post (X + LinkedIn, tag Sonar, Future AGI, WeMakeDevs), starring the Omega repo.

**Disqualifiers:** faked logs, staged demos, recycled projects, an unattended run shorter than 6 consecutive hours, a SonarQube gate that is not passing on `main`.

## Current state

PR #12 (`feat/night-shift-pipeline-ui-report`, https://github.com/akkki007/miro/pull/12) adds the pipeline, the web app (`npm run ui`), Sonar issues in agent prompts, the HTML Morning Report, retry-on-resume and fail-fast on a rejected API key. Its SonarQube gate passes. 82 tests pass.

Already built, so do not rebuild:

- Detection with checkpoints per batch, crash resume tested with a real `SIGKILL`: `src/runner/`
- Detective and Fixer agents, Tirion fixer backend: `src/agents/` (`tirionFixer.ts`)
- 3-layer Gatekeeper (anti-cheat diff rules, intent reviewer, Sonar gate): `src/gatekeeper/`
- Checkpointed 200x verifier: `src/verifier/verify.ts`
- Idempotent PRs, markdown + HTML report: `src/reporter/`
- End-to-end Omega workflow: `src/workflow/nightshift.ts`
- Web app: `src/ui/` (server, repo registry, `public/` front end; the only site, it also tells the story from run a1-check)

**Not proven yet:** a live run against a real model (the key in `.env` returns 401) and the real Tirion CLI (not installed here; only a stub test exists).

## Ground rules

- **Never add Claude (or any AI) as a co-author** in commit messages or PR descriptions.
- Node 22.18+, TypeScript run directly by Node (no build step). `npm run typecheck` and `npm test` must stay green.
- **Every PR must pass the SonarQube gate** (new-code reliability, security and maintainability ratings A, duplication under 3%, hotspots reviewed). Do not change the gate or weaken `sonar-project.properties`. Past findings to avoid: request or CLI values reaching `fs` paths, unawaited promises, ambiguous regex alternation, bare `"git"`/`"gh"` in `execFile` (use `GIT`/`GH` from `src/tools/binaries.ts`).
- Anything that touches run state must stay **idempotent and resumable**: write with `writeJsonAtomic`, never redo finished work after a resume.
- UI work reuses the design tokens in `src/ui/public/app.css`. Render model or test text with `textContent`/escaping, never `innerHTML`.
- Do not commit `.env` or secrets. Add unit tests with each feature, in the style of the existing `*.test.ts` files.

## Phase A — Eligibility blockers (people, not code)

| # | Action | Owner | When |
|---|---|---|---|
| A1 | Put a working `OPENAI_API_KEY` (or `OPENROUTER_API_KEY`) in `.env`. Confirm with `npm run nightshift -- hunt --reruns 20 --batch-size 10 --verify-runs 20` | Anyone | Today |
| A2 | Install the Tirion CLI. Confirm `tirion --prompt "<text>"` edits files headless, then adapt `src/agents/tirionFixer.ts` to its real flags and output | Anyone | Today |
| A3 | Merge PR #12 to `main`, confirm the Sonar gate is green on `main` | Repo owner | Today |
| A4 | README "AI tools used" section: list every AI tool used, say Tirion is the main build tool, and actually build some remaining features with Tirion (judges and the demo video check this) | Team | Dec 22 |
| A5 | Star the Omega GitHub repo, fill in the Tirion/Omega feedback form, post on X and LinkedIn tagging Sonar, Future AGI and WeMakeDevs (links are added at submission and must be live before close) | Each member | Dec 23 |

## Phase B — Features, in build order

Each task lists the files, the behavior, and how to know it is done.

### B1. Agent roles and hand-off timeline

*Why: Omega score ("agents with clear roles that hand work to each other") and the Best "work together" tier.*

- In `src/workflow/nightshift.ts`, make the roles explicit: Runner → Triage → Detective → Fixer → Gatekeeper → Verifier → Reporter.
- Log an `agent.handoff` event with `{ from, to, testId | groupId, artifact }` at each transition, using `createLogger` from `src/tools/log.ts`.
- Default the Fixer to Tirion when `findExecutable("tirion")` finds it (`src/tools/binaries.ts`). Fall back to the Omega model agent. Log which backend ran in `fixer.start`.
- Show a compact hand-off timeline in the web app run view (`src/ui/public/app.js`, `server.ts` runView) and in `src/reporter/morningReportHtml.ts`.

Done when: a run's `runs/<id>.jsonl` contains one hand-off per stage per test, the UI and HTML report show them, and a test asserts the event order.

### B2. Failure fingerprinting and grouped fixes

*Why: Trunk's best idea. One root cause fixed once, fewer model calls, a visible agent hand-off. Also steers work with Sonar.*

- New `src/tools/fingerprint.ts`:
  - `fingerprint(sampleFailure, testFile): string` builds a key from the error type (`AssertionError`, `TestTimeoutError`, …), the message with quoted values, numbers, absolute paths and `line:col` stripped, and the first stack frame outside `node_modules`.
  - `groupFlaky(flaky: FlakinessStat[]): { groupId, key, members }[]`.
  - Expected on `demo-repo`: the two `cart` tests form one group. All the others stay alone (their failure messages differ).
- New Omega tool step `triage` between `detect` and `remediate` in `nightshiftWorkflow()`, writing `groups.json` in the run directory. It must be idempotent: reuse the file on resume.
- Change `run_remediation` to iterate groups:
  - One Detective call on the lead test, with every member's failure in the prompt (extend `DiagnoseOptions` in `src/agents/detective.ts`).
  - One Fixer call. The Gatekeeper's `allowedFiles` is the union of all members' files.
  - Extend `verifyFix` in `src/verifier/verify.ts` to take several target test ids. Every member must pass every rerun, and no healthy test may regress.
  - Still write per-test outcome files (use `outcomeBase`) so resume, the report and the UI keep working.
- Order groups by open Sonar issues on their files (`fetchSonarIssues` in `src/gatekeeper/sonarIssues.ts`), then by failure rate. Log the reason for the ordering.

Done when: tests cover grouping, a grouped fix, a multi-target verify, and resume in the middle of a group. The demo-repo run reports "1 fix resolved 2 tests".

### B3. Worst offenders and the cost of flakiness

*Why: "would a real team leave this running?" (20 points). Trunk sells hours, not percentages.*

- `src/runner/batch.ts`: record wall time per batch in the batch file. Add `suiteMs` (median) to `DetectionSummary` in `src/runner/detect.ts`. Keep older batch files without it readable.
- New `src/tools/impact.ts`:
  - `pRed = 1 − Π(1 − failureRate)` over flaky tests: the chance a CI run goes red from flakes alone.
  - `ciHoursPerMonth = pRed × suiteMs × ciRunsPerMonth / 3.6e6`.
  - Add `ciRunsPerMonth` to `NightShiftConfig` (`src/config.ts`, default 600). Label every figure an **estimate** in the UI and report.
  - Compute before and after, where "after" sets each verified fix's rate to 0.
- Web app run view: a ranked offenders table (rate bar, share of red builds) and a "≈ N CI hours/month saved" stat.
- HTML report headline: add the same stat.

Done when: unit tests cover the math (including zero flaky tests) and both views show the numbers on a demo-repo run.

### B4. Long unattended shift with regression watch

*Why: the 6-hour requirement, Omega's "long run" criterion, and trust.*

- New CLI command `nightshift shift --hours 7 --interval 45m [--repo <dir>] [--fixer omega|tirion]` in `src/cli.ts`, as an Omega workflow loop with a checkpoint per cycle. Each cycle:
  1. Re-detect.
  2. Hunt new flaky groups.
  3. Re-verify previously fixed tests to catch regressions.
  4. Append to history.
  5. Sleep until the next cycle.
- Log timestamped lines to `runs/<id>.jsonl`. It must survive a `SIGKILL` and `resume` (reuse the lock and checkpoint code in `src/runner/runState.ts`). Honor the existing `maxRuntimeMs` and the persistent budget.
- New `src/tools/history.ts`: per-test state across runs (`healthy | flaky | fixed | regressed`) in `runs/history.json` (tracked, so it counts as evidence).
  - Web app: a per-test status strip.
  - Report: a "regressed since last fix" section.
- Add a "Start overnight shift" option to the web app start panel (`src/ui/public/app.js`, `src/ui/server.ts` `startRun`).

Done when: a short shift (e.g. `--hours 0.05 --interval 1m`) runs several cycles in a test with an injected clock, survives a simulated kill using the pattern in `src/runner/crash.test.ts`, and `history.json` records the transitions.

### B5. Alerts and a nightly schedule

- Optional `NIGHTSHIFT_WEBHOOK_URL` (document it in `.env.example`). When the report is written, POST a Slack-compatible summary: headline, hours saved, what failed, report link.
  - Implement it as an Omega tool step. Record "sent" in run state so a resume never posts twice.
  - Never log the URL.
- New `.github/workflows/nightshift.yml`: `workflow_dispatch` plus a nightly cron, running `nightshift hunt` on `demo-repo` with a budget cap. It skips cleanly when the model-key secret is absent and uploads `runs/` and `reports/` as artifacts.

Done when: a test proves one webhook per run even after a resume, and the workflow runs from the Actions tab.

### B6. Morning Report polish

*Why: the AirPods bonus. Keep it honest.*

- `src/reporter/morningReportHtml.ts`: put the hours-saved stat and the hand-off timeline in the headline.
- Add a "Grouped root causes" section ("1 fix resolved 2 tests").
- Keep "What went wrong" prominent: crashes and resumes, regressions, transient errors, tests that stayed unresolved.
- Update `src/reporter/morningReportHtml.test.ts` (including the HTML-escaping test).

## Schedule (IST)

| When | Work |
|---|---|
| Dec 21, afternoon and evening | A1–A3 (people). B1, B2, B3 with tests |
| Dec 22, morning | B4. A real short `hunt` with a valid key and Tirion. Fix whatever breaks |
| **Dec 22, by about 1 PM** | **Start `nightshift shift --hours 7` on `demo-repo` and do not touch it.** Do B5 and B6 in a separate checkout while it runs, so the long run's files are never changed |
| Dec 22, evening | Commit `runs/` evidence, open the PR, get the Sonar gate green, merge to `main` |
| Dec 23 | Record the demo video (problem → Tirion builds → agents work → pull-the-plug → Morning Report), submit, post socially. Keep the morning free for a re-run if the long run failed |

## Verification checklist (before submitting)

- [ ] `npm run typecheck` and `npm test` pass; every PR's Sonar gate is green, and `main` passes too
- [ ] A real `hunt` with a valid key and Tirion produced at least one verified fix on a PR branch, and an HTML report
- [ ] Kill a run with `pkill -9` mid-job, run `resume`: the log shows no repeated batch or fix
- [ ] `runs/` has the 6-hour-plus log with timestamps, a crash and resume in it, and nobody touched the run
- [ ] The web app shows hand-offs, ranked offenders with hours, groups and the report link; checked at mobile width
- [ ] README lists all AI tools used and how to run everything; LICENSE present; no secrets in the repo
- [ ] Demo video is 3 minutes or less and shows both tools and the pull-the-plug test
- [ ] Feedback form sent, social posts live, Omega repo starred

## Risks

- **Tirion's real CLI may differ from `--prompt`.** Adapting `tirionFixer.ts` is cheap but needs it installed; do A2 first.
- **The long run must be hands-off for 6 consecutive hours.** Start it early and keep a fallback slot on Dec 23 morning.
- **B2 changes verification semantics.** Keep per-test outcomes so the report, resume and UI stay compatible.
- **Impact numbers are estimates.** Label them clearly. Judges penalise fake-looking claims, and the rules disqualify faked logs.

## Skipped on purpose

- **Auto-quarantine** (Trunk's core feature): our Gatekeeper rejects skipped tests as cheats, so offering it would contradict our pitch. If wanted later, show it only as a human-approved suggestion in the report.
- Environment segmentation, on-prem, multi-CI support, Jira integration (`--publish-issue` already opens a GitHub issue).
