# Night Shift submission checklist

Live tracker for the WeMakeDevs Night Shift submission. Update it as work lands.
**Deadline: Wed Dec 23, 11:59 PM IST.** Submission form: https://www.wemakedevs.org/hackathons/nightshift/submit

Legend: ✅ done and verified · 🟡 partly done · ⬜ not started · 🔒 needs a person (account, recording, clock)

_Last updated: Dec 22 (IST), after the green `main` and the first real hunts._

## Blockers that decide eligibility

| # | Requirement | Status | Evidence / what is left |
|---|---|---|---|
| 1 | Public repo started during the hackathon | ✅ | https://github.com/akkki007/miro, public, first commit Dec 20 |
| 2 | SonarQube Cloud gate **passing on `main`** | ✅ | Gate `OK` on all 5 conditions after `cb221ad`; CI green. Re-check right before submitting |
| 3 | README explains the agents and how to run them | ✅ | `README.md` |
| 4 | README lists AI tools besides Tirion | ✅ | "AI tools used" section; Tirion row names what Tirion built. Update it if more is built with Tirion |
| 5 | **Run log: 6+ hours unattended**, with timestamps | ✅ | **`overnight-2` done**: Dec 22 14:02 to 20:59 IST, 10 of 10 cycles over 6 h 57 min on `demo-repo`, `--fixer tirion`, nobody touched it. 6 verified fixes, all held through 45 re-checks (0 regressions), 1 test left for a person, 0 failed cycles, 0 errors. Committed unedited: `runs/overnight-2*.jsonl`, `runs/history.json`, `reports/overnight-2*`. (`overnight-1` stopped at 06:37 IST by a Windows Update restart; kept out of the repo) |
| 6 | Pull-the-plug test | 🟡 | **Done live on Dec 22**: run `plug-1` (`runs/plug-1.jsonl`) was force-killed at 21:14:17 IST with 5 of 12 batches saved; `nightshift resume plug-1` continued from batch 6 and finished. Batches 1 to 5 were not rerun, each batch saved exactly once. Real `SIGKILL` tests also pass in CI, and `a1-check` survived 4 resumes. Only left: show it once in the demo video |
| 7 | Demo video, 3 minutes or less | 🔒 | Not recorded. Show: Tirion building, agents working, pull-the-plug, Morning Report |
| 8 | **Built with Tirion** (the main build tool) | 🟡 | `nightshift doctor` built by Tirion (session `sess_01946a4bfbbff36e`, 9m 06s, 20 tool calls, 3 failed, $0.05, model gpt-6-luna), then reviewed and fixed by hand. Build a second feature with Tirion for a stronger story, and show it in the video |
| 9 | Feedback form on Tirion and Omega | 🔒 | Draft notes below |

## The submission form, field by field

### Part 1: Project details (all required)

| Field | Status | Value / notes |
|---|---|---|
| Project title | ✅ | `Miro: Night Shift flaky-test hunter` |
| Demo video (YouTube/Loom, public or unlisted) | 🔒 | _link here once recorded_ |
| GitHub repository | ✅ | https://github.com/akkki007/miro |
| SonarQube Cloud project | ✅ | https://sonarcloud.io/project/overview?id=akkki007_miro |
| Run log (link into `runs/`) | ⬜ | _link to the 6h shift log, e.g. `https://github.com/akkki007/miro/blob/main/runs/<shift-id>.jsonl`_ |
| What chore, and how do the agents work? | 🟡 | Draft below |
| How far did you take Tirion, Omega and SonarQube? | 🟡 | Draft below; finish after the long run |

**Draft: the chore and how the agents work**

> Flaky tests fail at random and make CI untrustworthy. Miro hunts them overnight. A Runner reruns the suite hundreds of times in shuffled order and finds tests that fail sometimes. Triage groups failures that share a root cause, so one fix can resolve several tests. A Detective agent diagnoses each group read-only. A Fixer (Tirion, or an Omega model agent) makes the smallest edit in an isolated git workspace. A three-layer Gatekeeper then reviews it: deterministic anti-cheat rules (no skips, retries, longer timeouts, deleted or loosened assertions), an independent intent reviewer, and the SonarQube Cloud quality gate. A Verifier reruns the fix 200 times with shuffled seeds and checks no healthy test regressed. A Reporter opens one idempotent PR per fix and writes a Morning Report, then the run waits for a human: nothing is ever auto-merged. Every hand-off is an `agent.handoff` event in the run log. The whole pipeline is an Omega workflow with a checkpoint after every step, so `kill -9` and `nightshift resume` continue from the last saved step without repeating a batch, a fix, a PR, or spending tokens twice. `nightshift shift` repeats this every 45 minutes overnight and re-checks earlier fixes for regressions.

**Draft: how far we took the tools** _(update with real numbers after the 6h run)_

> Omega: the full pipeline, per-step checkpoints, resume with no repeated work, a persistent spend cap, human approval gate. SonarQube: gate on every push and PR, open Sonar issues fed into the agents' prompts, gate as the third check on every fix. Tirion: used to build features, and as the headless Fixer backend via `tirion --prompt`. _(Add specifics once item 8 is done.)_

### Part 2: Best Morning Report (optional, AirPods)

| Field | Status | Notes |
|---|---|---|
| Link to the morning report | 🟡 | Use the 6 h shift report on GitHub: https://github.com/akkki007/miro/blob/main/reports/overnight-2.md (the `.html` next to it is the designed version; GitHub shows its source, so the `.md` reads better as a link). The Vercel landing site was removed on Dec 22 |

### Part 3: Feedback (both required)

Honest notes from what we actually saw. Add the team's own experience before sending.

**Tirion** (draft)
- Worked: Windows installer is scripted and has `-DryRun`; `tirion doctor` is a clear health check; headless `--prompt` with `--format result-json` returns outcome, exit code, tool counts and token usage in one object.
- Rough edges: 305 MiB download; the default model (`gpt-6.2-sol`, about $2 / $10 per million tokens) is about 20 times the price of a small model, and a trivial prompt already sends ~9.5k input tokens, so unattended use needs a cheaper model set up front; docs do not say plainly that `--prompt` works without a TTY.
- Missing: _(add: anything that broke while building with it)_

**Omega** (draft)
- Worked: a checkpoint per superstep made crash-resume simple to build and to test with a real `SIGKILL`.
- Rough edges / missing: _(add the team's own notes; none recorded yet)_

### Part 4: Keychron giveaway (optional)

| Field | Status | Notes |
|---|---|---|
| X post (tag @SonarSource @FutureAGI_ @WeMakeDevs, say it is for Night Shift) | 🔒 | _link_ |
| LinkedIn post (same tags) | 🔒 | _link_ |

## Other tasks

| Task | Status | Notes |
|---|---|---|
| Star the Omega repo (https://github.com/future-agi/omega) | 🔒 | Each team member, for the draw |
| Real hunt with a valid key | ✅ | `real-2`: 3 of 7 fixed and verified, 0 rejected by the gate, $0.0098. Not committed (too short to count as evidence) |
| Hunt with Tirion as the Fixer | ✅ | `tirion-2` (`runs/tirion-2.jsonl`, `reports/tirion-2.html`): 15 min, 14 fix attempts all `backend: tirion`, 13 passed the Gatekeeper, 1 fix verified 20/20 (`status` timing race), 5 unresolved (verifier blamed the flaky `pricing-random` test for regressions; reviewer rejected `cart` private-cart fixes). Miro-side spend $0.0036; Tirion spend about cents on `gpt-6-luna`. Fixer hardened: build mode, workspace-only access, `fail-on-ask`, 7 min cap, no test running inside Tirion, exit 1 keeps the edit |
| Mobile check of the web app | ✅ | Checked at 390px width |
| Clearer error for unsupported repos | ✅ | UI lists the supported frameworks and how each is detected |
| Reports and `runs/` committed as evidence | ✅ | `overnight-2` logs and reports copied byte-for-byte from `Desktop\miro-shift2` and committed |
| Final check on `main`: CI green, Sonar gate OK, no secrets in repo | ⬜ | Do right before submitting |

## Order of work

1. Build or change one real feature with Tirion (item 8) and run one Tirion-fixer hunt.
2. **Start the 6-hour shift as early as possible**, then leave it alone. Nothing else touches that checkout.
3. While it runs: record the Tirion part of the video in a separate checkout, write the posts, fill in the feedback.
4. After it finishes: commit `runs/` and the report, record the pull-the-plug and Morning Report parts, finalise the README, check `main` is green.
5. Submit, then post the links.

## Change log

- Dec 22 21:14 IST: pull-the-plug test `plug-1`: killed mid-run, resumed from its checkpoint, no batch lost or repeated.
- Dec 22 20:59 IST: `overnight-2` finished (10/10 cycles, 6 h 57 min, 6 fixes held, 0 errors). Logs and reports committed.
- Dec 22 evening IST: the landing page was merged into the web app (`npm run ui`); `landing/` and its Vercel site removed.
- Dec 22 14:02 IST: `overnight-2` started (7 h, Tirion fixer, pid 13100).
- Dec 22 midday IST: `overnight-1` found dead (Windows Update restart at 06:37 IST). Plan: harden the Tirion fixer, test it, then start `overnight-2` with `--fixer tirion`.
- Dec 22 02:14 IST: 7h shift `overnight-1` started in `miro-shift`.
- Dec 22: Tirion built `nightshift doctor` (tests: 145 pass on Linux CI-equivalent).
- Dec 22: `main` fixed (CI test, Sonar security findings), gate OK. Tirion installed and authenticated. First real hunts run. This file created.
