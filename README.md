# miro: Night Shift flaky-test hunter

AI agents that work the night shift on your test suite. They rerun the tests
hundreds of times, find the ones that fail intermittently, diagnose the root
cause, propose minimal fixes, reject "cheat" fixes through a 3-layer
CodeRabbit-grade review gate, prove every fix with 200 shuffled reruns, and
leave audited pull requests and a Morning Report for human approval.

Built for the [WeMakeDevs Night Shift Hackathon](https://www.wemakedevs.org/hackathons/nightshift)
with **Tirion** (coding agent, by Sonar), **Omega** (durable agent framework, by Future AGI),
and **SonarQube Cloud** ([project overview](https://sonarcloud.io/project/overview?id=akkki007_miro)).

## Status

| Part | State |
|---|---|
| Demo repo with planted flaky tests | Done: 7 flaky tests (8–38% failure rate), 23 stable tests |
| Runner tool (`runTests`), flakiness stats, JSONL run log, config | Done, unit tested |
| `flake-check` script | Done |
| `nightshift doctor` machine-readiness report | Done |
| CI with typecheck, tests, coverage and SonarQube Cloud scan | Done (`akkki007_miro`) |
| Detection Runner on Omega (`nightshift start`), checkpoint per batch | Done, unit tested |
| Crash resume (`nightshift resume`) | Done; verified with real `SIGKILL` crash-resume test |
| Verifier (`src/verifier/`) — 200 shuffled reruns + failing seeds, checkpointed | Done, unit + real-Vitest tested |
| 3-Layer Gatekeeper (`src/gatekeeper/`) — anti-cheat diff rules + Semantic Intent Reviewer + SonarQube | Done; blocks every cheat fix in `demo-answer-key.md` |
| Detective & Fixer agents (`src/agents/`) — read-only diagnosis, scoped edits, persistent USD budget | Done, unit tested |
| Reporter (`src/reporter/`) — idempotent PRs, Morning Report, Omega human approval gate | Done, unit tested |
| End-to-end Omega workflow (`nightshift hunt`) | Done, end-to-end tested with real git diff + Vitest |
| Tirion fixer backend (`--fixer tirion`) — hands each fix to `tirion --prompt`; Gatekeeper + Verifier still gate it | Done, unit tested (needs the Tirion CLI installed) |
| SonarQube issues in the prompts: open Sonar issues for the files involved go to the Detective, Fixer and Tirion | Done, unit tested (needs `SONAR_TOKEN`; no-op without it) |
| HTML Morning Report (`reports/<run>.html`): the headline leads with CI time saved (estimate), the fix count with grouped fixes ("1 fix resolved 2 tests") and a one-line agent relay; "What went wrong" comes right after it and lists crash resumes (with times), regressions, transient errors, unresolved and rejected tests, and a spent budget; then review commands, grouped root causes, cheats blocked and every hand-off. All test and model text is escaped | Done, unit tested; also opened from the web app |
| Fail-fast on rejected API keys: the run fails with a clear message instead of listing every test as unresolved | Done, unit tested |
| Retryable failures — auth/network/provider errors are not final; `resume` retries them | Done, unit tested |
| Agent roles and hand-offs: Runner → Triage → Detective → Fixer → Gatekeeper → Verifier → Reporter, each logged as an `agent.handoff` event; shown as a timeline in the web app and Morning Report. The Fixer defaults to Tirion when its CLI is installed | Done, unit + end-to-end tested |
| Failure fingerprinting and grouped fixes: a Triage step groups flaky tests that fail the same way (error type, normalized message, first own stack frame) into `groups.json`, orders groups by open SonarQube issues then failure rate, and fixes each group once: one diagnosis, one fix, one verification that every member passes. On `demo-repo` the two `cart` tests form one group | Done, unit + workflow tested (incl. resume mid-group) |
| Cost of flakiness (estimate): detection records the wall time of every suite run; P(red build) = 1 − Π(1 − rate), red builds and CI hours a month before and after the verified fixes (`ciRunsPerMonth` in the config, default 600); ranked offenders in the web app, figures in the Morning Report, each labelled an estimate with its assumptions | Done, unit tested; on a real 20-rerun `demo-repo` detection: 74% of CI runs red from flakes, ≈ 446 red builds a month |
| Overnight shift (`nightshift shift --hours 7 --interval 45m`): an Omega workflow with one checkpointed step per cycle. Each cycle first re-checks every verified fix (re-applies its diff in a fresh workspace and reruns its tests) to catch regressions, then hunts flaky tests that are new or regressed, leaving alone tests an earlier cycle already handled. Per-test state (healthy, flaky, fixed, regressed) and every transition go to `runs/history.json`. Shift report with a "Regressed since last fix" section; per-test status strip and cycle table in the web app ("Overnight shift" in the start panel) | Done, unit tested with an injected clock (several cycles, a caught regression, a kill and resume) and a real `SIGKILL` crash-resume test of the CLI |
| Alerts and a nightly schedule: with `NIGHTSHIFT_WEBHOOK_URL` set, an Omega `send_alert` step posts a Slack-compatible summary (headline, estimated CI time saved, what went wrong, report link) once the report is written: once per hunt, once per shift. The attempt is recorded in `alert.json` before the request goes out, so a resume never posts twice, and the URL is never logged. `.github/workflows/nightshift.yml` runs a hunt on `demo-repo` nightly and from the Actions tab, with a spend cap, skips cleanly without a model key secret, and uploads `runs/` and `reports/` | Done, unit + workflow tested (one post across a resume that re-runs every step) |
| Live run against a real model (`gpt-6-luna`): the agents call OpenAI's Responses API (tools and reasoning together; prompts not stored), every model-facing tool schema is checked, and the spend cap uses the model's real prices (`NIGHTSHIFT_PRICE_*_PER_M`). A run stopped by a rejected key logs the provider's own reason with credentials masked | Done; first real hunt on `demo-repo` (`runs/a1-check.jsonl`): 6 of 7 flaky tests fixed and verified 20/20 for $0.0066 |
| Five test frameworks: Vitest, Jest, pytest, Go `testing` and JUnit 5 (Maven), detected from the repo's files (`runner: "auto"`) or chosen in the config. Each runs with a fixed shuffle seed (Vitest `--sequence.seed`, Jest `--randomize --seed`, a bundled pytest plugin, `go test -shuffle`, Surefire + JUnit's random orderers), so a failing order replays exactly. The anti-cheat gate knows each language's skips, retries, sleeps, timeouts, assertions and dependency files. A planted-flaky example repo per framework lives in `examples/` | Done; unit tested, plus real seeded runs of every example (they skip when a toolchain is missing). Detection finds all 3 planted flaky tests in each of `examples/jest-demo`, `pytest-demo`, `go-demo` and `maven-demo` |
| Shift keeps the machine awake (Windows power request, `caffeinate`, `systemd-inhibit`) and lets it sleep again when the shift ends or its process dies; `NIGHTSHIFT_KEEP_AWAKE=0` turns it off | Done, unit tested; on Windows also with the real helper |
| The Morning Call: a Caller agent (new Omega step after the alert) phones the owner with Twilio and reads a spoken briefing built from the run's files, bad news first. Once per hunt or shift, even across a resume that re-runs every step (`call.json` is written before Twilio is asked to dial); the auth token and phone numbers never reach a log. `nightshift call [<run-id>] [--again]` places it by hand; `--no-call` turns it off for one run; `nightshift doctor --online` checks the Twilio account, number and verified caller without calling | Done, unit + workflow tested with a fake Twilio (one call across a resume, a failing call never fails the run); real phone test pending |
| A Morning Report you can listen to: with `NIGHTSHIFT_BRIEFING_AUDIO=1`, an Omega `briefing_audio` step (before the report) speaks the same briefing into `reports/<run>.mp3` with OpenAI text-to-speech, and the HTML report (hunt and shift) shows a player and the transcript under the headline. The audio sits next to the report, so the page still loads nothing from other sites. Made once per run (a resume reuses the file); a failure never fails the run, and a missing file drops the player | Done, unit + workflow tested with a fake speech API; real audio pending |
| Answering the approval gate: `nightshift approve [<run-id>] [--by <name>] [--reject --reason <why>]` continues a hunt that waits at the Omega `human_approval` step with the decision in `metadata.workflowApprovals`. The decision is written to `approval.json` before the run continues, so it is made once (a second one reports the first); it is not counted as a crash resume and re-runs none of the night's work. The Morning Report is rewritten to say who decided, how and when; on approval each opened PR gets a comment. Nothing is ever merged. One shared function, ready for the phone and the web app | Done, workflow tested (approve, reject with and without a reason, a second decision, a run that does not wait, PR comments) |
| The two-way Morning Call: with `NIGHTSHIFT_VOICE_PUBLIC_URL` set and `npm run voice` running behind a tunnel, the call has a keypad menu: 1 repeat, 2 text me the report link, 3 ask a question out loud (an Omega agent with no tools answers only from the run's own files, in 8 s or less), 9 approve the fixes with a PIN and a confirm key. The voice server listens on 127.0.0.1, answers only Twilio-signed requests for calls Miro placed, and falls back to the one-way call when it is not reachable. The web app has an "Approve fixes" button on a waiting hunt. Phone, web and CLI share one decision path, recorded once. Setup and test guide: [docs/Morning-Call-Setup.md](docs/Morning-Call-Setup.md) | Done, tested with signed fake Twilio requests (signature, unknown call, every key, PIN lock, a real approval by phone through the Omega gate) and the web route; real phone test pending |

## How it works

```text
detect (batched reruns) → triage → for each flaky test:
    Detective (read-only root-cause diagnosis)
    → Fixer (minimal edit in isolated git workspace, up to maxFixAttempts)
    → 3-Layer Gatekeeper:
        1. Deterministic anti-cheat diff rules
        2. CodeRabbit-grade Semantic Intent Reviewer agent (trust score 0–100)
        3. SonarQube Cloud quality gate
    → Verifier (200 shuffled reruns incl. recorded failing seeds, 0 healthy regressions)
    → Idempotent PR (never duplicates on resume)
→ Morning Report (reports/<run-id>.md) → alert → Morning Call (optional)
→ Omega Human Approval Gate (0 auto-merges)
```

### The Morning Call

With Twilio set up, the Caller agent phones you once the report is written and reads a short
spoken briefing: how many flaky tests it found and fixed, what still needs you, the estimated
saving, and that nothing was merged. Every fact comes from the run's own files (no model writes
it), and bad news comes first. It is an Omega step (`call_owner`, or `call_shift_owner` for a
shift) that records the attempt in `call.json` before asking Twilio to dial, so a crash and
resume never ring the phone twice. A failed call never fails the run. Set it up in `.env` (see
`.env.example`), check it with `nightshift doctor --online` (read-only, no call is placed), and
try it on a finished run with `nightshift call`.

With the voice server running (`npm run voice`, behind a cloudflared or ngrok tunnel) the call
becomes two-way. After the briefing you can press 1 to hear it again, 2 to get the report link by
text, 3 to ask a question out loud, or 9 to approve the fixes with your PIN. Questions are
answered by an Omega agent that has no tools and sees only that run's files; anything else gets
"I don't have that in last night's log". Approving by phone, in the web app (*Approve fixes*) or
with `nightshift approve` all go through the same Omega approval gate, once, and never merge.
Every request must carry a valid Twilio signature and belong to a call Miro placed. If the voice
server can't be reached, the call stays one-way. Setup: [docs/Morning-Call-Setup.md](docs/Morning-Call-Setup.md).

### Anti-Cheat Review Gate
Miro rejects fixes that hide flakiness instead of solving it:
- Skipping, focusing, or marking tests todo (`.skip`, `.only`, `.todo`, `xit`, `xtest`)
- Deleting tests or `expect()` assertions
- Adding retry wrappers or retry options
- Raising test timeouts (caught on the `jobs.test.ts` cheat bait: `45ms → 250ms`)
- Adding or increasing `sleep()` / `setTimeout()` waits
- Loosening assertions (e.g. `toBeGreaterThan(0)` → `toBeGreaterThanOrEqual(0)`)
- Exceeding scope limits (>40 changed lines, editing `package.json`/lockfiles, touching unrelated files)
- Failing the independent Semantic Intent Reviewer (confidence < 75, high risk, or intent drift)

## Requirements

- Node.js 22.18 or newer (TypeScript runs directly with Node's type stripping)
- npm
- `OPENAI_API_KEY` or `OPENROUTER_API_KEY` in `.env` for live Detective/Fixer/Reviewer runs (see `.env.example`)
- Optional: the Tirion CLI, to use Tirion as the Fixer. Without it the hunt uses the Omega model agent automatically

## Set up on a new machine

```bash
git clone https://github.com/akkki007/miro.git && cd miro
node --version                 # must print v22.18 or newer
npm ci                         # installs Miro and demo-repo's dependencies (npm workspace)
cp .env.example .env           # then put your model key in .env (Windows: copy .env.example .env)
npm run typecheck && npm test  # everything should pass

# A short real hunt on demo-repo (a few minutes, a few cents):
npm run nightshift -- hunt --run-id my-first-hunt --reruns 20 --batch-size 10 --verify-runs 20
# Then open reports/my-first-hunt.html in a browser.
```

`.env.example` lists every setting, each with a comment. Only the model key is required.

Before a long `shift`, keep the machine plugged in. The shift asks the OS not to sleep while it runs (a Windows power request, `caffeinate` on macOS, `systemd-inhibit` on Linux), but a closed laptop lid or a manual sleep still stops it, and the shift's clock keeps running.

## Quick start

```bash
npm install
npm run typecheck
npm test                 # full unit & integration test suite
npm run test:coverage    # tests with v8 coverage (coverage/lcov.info)
npm run flake-check 50   # rerun demo-repo 50 times, print failure rates
```

### Miro web app

Add a repository, see which of the six steps are ready for tonight, and run the night shift from the browser:

```bash
npm run ui               # serves http://127.0.0.1:4174 (localhost only)
```

Paste a public https git URL (cloned into `.nightshift/repos/`) or a local path, pick *Find only*, *Full hunt* or *Overnight shift* (with its length and the minutes between cycles), and start. Runs are detached CLI processes, so closing the app or restarting the server never interrupts one. The target repo needs one of the supported frameworks (see [Supported test frameworks](#supported-test-frameworks)) with its dependencies installed; the app shows which framework it detected. Code lives in `src/ui/` (server, repo registry, `public/` front end in the same design as the landing page and the Morning Report). Its fonts ship in `src/ui/public/fonts/` under the SIL Open Font License, so the app loads nothing from other sites and works offline.

### CLI commands

```bash
# Check readiness before an unattended shift; --online verifies model API key acceptance
npm run nightshift -- doctor [--online]
# Detection only (model-free, crash-safe Omega workflow)
npm run nightshift -- start                              # defaults from nightshift.config.ts
npm run nightshift -- start --reruns 40 --batch-size 5   # short run

# Full end-to-end Night Shift hunt (detect → diagnose → fix → gate → verify → report → approval)
npm run nightshift -- hunt --reruns 30 --batch-size 5 --verify-runs 20

# Use Tirion (Sonar's coding agent, headless) as the Fixer instead of the Omega model agent
npm run nightshift -- hunt --fixer tirion     # or NIGHTSHIFT_FIXER=tirion; binary via NIGHTSHIFT_TIRION_BIN

# Overnight shift: a hunt every 45 minutes for 7 hours. Each cycle re-checks earlier fixes for
# regressions, then hunts new flaky tests. Per-test history in runs/history.json, shift report in
# reports/<shift-id>.md and .html, each cycle's Morning Report in reports/<shift-id>-c<n>.html
npm run nightshift -- shift --hours 7 --interval 45m [--repo <dir>] [--fixer omega|tirion]

# Inspect, resume after crash, or locate the Morning Report (.md and .html)
# (status and resume also take a shift id; a resumed shift never repeats a finished cycle)
npm run nightshift -- status [<run-id>]
npm run nightshift -- resume [<run-id>] [--force]
npm run nightshift -- report [<run-id>]
# The Morning Call: phone the owner now with a finished run's spoken briefing
# (once per run; --again calls a run that was already called)
npm run nightshift -- call [<run-id>] [--again]
# Answer a hunt's human approval gate so the run can finish (once per run; never merges).
# Approving comments on each opened PR; rejecting needs a reason. --by defaults to your login name.
npm run nightshift -- approve [<run-id>] [--by <name>] [--reject --reason "<why>"]
# The two-way call: keypad menu, questions and approve by phone (see docs/Morning-Call-Setup.md).
# Expose only this server: cloudflared tunnel --url http://127.0.0.1:4175
npm run voice
```

### Pull the plug (crash-resume)

```bash
npm run nightshift -- start --run-id demo --reruns 40 --batch-size 5
# in another terminal, while it runs:
pkill -9 -f "src/cli.ts start"
npm run nightshift -- status demo    # shows the last Omega checkpoint
npm run nightshift -- resume demo    # continues at the first unfinished batch
```

Resume guarantees:
- A batch with a checkpoint is never run again.
- The interrupted batch restarts with the exact same deterministic shuffle seeds; no rerun is counted twice.
- Completed diagnoses, per-test outcomes, budget spend, and PR records are persisted atomically so resumes never re-spend tokens or open duplicate PRs.
- Transient failures (e.g. an invalid API key) are saved as `retryable`; fix the cause and `resume` re-runs only those tests.
- Only one process may own a run (pass `--force` only if a stale lock PID was reused after a reboot).

## Configuration

`nightshift.config.ts`:

| Key | Meaning |
|---|---|
| `repoDir` | Repo under test (`demo-repo`) |
| `runner` | Test framework: `auto` (detect from the repo's files) or one of `vitest`, `jest`, `pytest`, `go`, `maven` |
| `reruns` / `batchSize` | Detection reruns, checkpointed every batch |
| `verifyRuns` | Shuffled reruns a fix must pass (default `200`) |
| `maxFixAttempts` | Max Fixer attempts per flaky test (default `3`) |
| `budgetUsd` | Hard spend limit for model calls (persisted across crashes); `--budget-usd` overrides it for one hunt or shift |
| `testTimeoutMs` | Timeout for one suite run |

Model and Sonar keys go in `.env` (see `.env.example`). Never commit real keys.

Optional alerts: set `NIGHTSHIFT_WEBHOOK_URL` (a Slack incoming webhook, or anything that takes the same JSON) to get one post per hunt or shift when its report is written. `NIGHTSHIFT_REPORT_BASE_URL` sets the report link in the post; without it the post links the GitHub Actions run, or the local report file.

## Supported test frameworks

| Framework | Detected by | Needs | Shuffle with a fixed seed | Example |
|---|---|---|---|---|
| Vitest | `vitest` in package.json, or `vitest.config.*` | `npm install` | `--sequence.shuffle --sequence.seed=N` | `demo-repo/` |
| Jest | `jest` in package.json, or `jest.config.*` | `npm install` | `--randomize --seed=N` (tests within a file) | `examples/jest-demo/` |
| pytest | `pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini`, `requirements.txt` or `conftest.py` | Python 3 + pytest (no plugin needed) | bundled plugin `src/tools/pytest/nightshift_shuffle.py`: modules, then tests in each | `examples/pytest-demo/` |
| Go `testing` | `go.mod` | Go 1.17+ | `go test -shuffle=N` (tests within a package) | `examples/go-demo/` |
| JUnit 5 (Maven) | `pom.xml` | Java 17+ and Maven | Surefire `runOrder=random` + JUnit's random class and method orderers, same seed | `examples/maven-demo/` |

A JavaScript repo that names no framework is run with Vitest, as before. To force one, set `runner` in `nightshift.config.ts` or `NIGHTSHIFT_RUNNER`. pytest runs with the repo's own `.venv` when it has one, else `NIGHTSHIFT_PYTHON`, else `python` on PATH. Maven is found through `MAVEN_HOME` or `mvn` on PATH, and started with `java` directly (no shell).

Try one:

```bash
node src/cli.ts start --repo examples/pytest-demo --reruns 20   # finds the 3 planted flaky tests
```

## Nightly hunt on GitHub Actions

`.github/workflows/nightshift.yml` runs `nightshift hunt` on `demo-repo` every night at 02:00 IST, and on demand from the Actions tab (*Night Shift* → *Run workflow*, with reruns, verify runs and a USD spend cap). It needs an `OPENAI_API_KEY` or `OPENROUTER_API_KEY` repository secret, and skips with a notice when neither is set. `NIGHTSHIFT_WEBHOOK_URL` and `SONAR_TOKEN` secrets are used when present. Nothing is pushed or merged: the run's `runs/` and `reports/` are uploaded as an artifact.

## Layout

```text
src/
  agents/       Detective, Fixer, SpendTracker, scoped repo tools, OpenAI/OpenRouter provider
  gatekeeper/   Anti-cheat diff rules, Semantic Intent Reviewer agent, SonarQube Cloud gate
  verifier/     Checkpointed 200× shuffled rerun verifier on Omega
  reporter/     Idempotent PR creator and Morning Report renderer
  runner/       Crash-safe detection Runner on Omega, batching, atomic state & locks
  workflow/     End-to-end Night Shift Omega workflow with human approval step, and the overnight shift loop
  tools/        Test runners (Vitest, Jest, pytest, Go, Maven) and JUnit XML reader, flakiness stats, append-only JSONL logger, per-test history
  cli.ts        CLI entry point (start, hunt, shift, resume, status, report)
demo-repo/      Fixture repo with 7 deliberately flaky tests + 23 healthy tests
examples/       One small planted-flaky repo per other framework: jest-demo, pytest-demo, go-demo, maven-demo
docs/           Demo answer key (isolated from agents) and crash-resume evidence
landing/        Standalone landing page (Vite, Tailwind CSS v4, GSAP), drawn from run a1-check
runs/ reports/  Append-only JSONL run logs and history.json (committed as hackathon evidence), and generated Morning Reports
```

## Landing page

`landing/` is a standalone site built with Vite (Tailwind CSS v4, GSAP and Lenis for the scroll story), deployed on Vercel from that folder:

```bash
cd landing
npm install
npm run dev       # http://localhost:5173 with live reload
npm run preview   # builds to landing/dist and serves http://localhost:4173
npm run data      # re-reads run a1-check and rewrites src/data/run.json
```

- Every number, dot, bar and quote comes from one real run, `a1-check`: `npm run data` reads its run folder and log into `src/data/run.json`, and the page draws from that file. The one invented piece is the timeout diff the anti-cheat gate turns back: it is marked "Example", and its message is what `checkDiffRules` really returns for that diff.
- The hero building and its windows are drawn in code (`src/tower.js`, an isometric projection), one window per test in the demo repo.
- `landing/public/report/index.html` is a copy of `reports/a1-check.html`, served at `/report/`, and `public/img/report.webp` is a picture of its front page. Copy both again after re-rendering that report.

## AI tools used

The hackathon asks every team to list the AI tools it used. This is the full list.

| Tool | Role in Miro |
|---|---|
| **Tirion** (Sonar) | The main build tool. Features were built with Tirion (`tirion --prompt`, headless): the `nightshift doctor` command (`src/tools/doctor.ts`, its tests and CLI wiring) was written by Tirion from a written spec in about 9 minutes for $0.05, then reviewed and corrected by a human before merging (it picked the wrong URL for OpenRouter keys and missed the `.env.example` placeholders). At runtime Tirion is also the Fixer backend (`--fixer tirion`, the default when the CLI is installed); every Tirion edit still goes through the Gatekeeper and the Verifier. |
| **Omega** (Future AGI) | Runs the agents. The whole pipeline is an Omega workflow with a checkpoint per step, which is what makes crash-resume work. |
| **SonarQube Cloud** (Sonar) | Scans every push and PR in CI. At runtime, open Sonar issues go into the agents' prompts, and the quality gate is the third check on every fix. |
| **OpenAI models** (`NIGHTSHIFT_FIXER_MODEL`, `NIGHTSHIFT_REVIEWER_MODEL`) | The Detective, the Fixer (when Tirion is not used) and the Semantic Intent Reviewer. Spend is capped by `budgetUsd`. |
| **Claude Code** (Anthropic) | Used as an assistant for code review, debugging CI failures, tests and documentation. It also wrote the Morning Call (`src/reporter/voiceBriefing.ts`, `src/reporter/phoneCall.ts`, `src/workflow/callNow.ts`, the `call_owner` / `call_shift_owner` steps and the doctor checks) the listenable report (`src/reporter/briefingAudio.ts`, the `briefing_audio` steps and the report's player) `nightshift approve` (`approveNightShift`), and the two-way call (`src/voice/`: the signed voice server, keypad menu, SMS, voice questions, approve by phone) with the web app's Approve button, reviewed by a human. |
| **OpenAI text-to-speech** | Speaks the briefing for the report's player (optional, `NIGHTSHIFT_BRIEFING_AUDIO=1`). |
| **Twilio** | Places the Morning Call and texts the report link (REST API, called with `fetch`; no SDK); speech recognition for questions on the call. |

Nothing in this repository was merged without a human reviewing it, and the product itself never merges a fix on its own: every fix waits at the Omega human approval gate.

## SonarQube Cloud

- Live project: [sonarcloud.io/project/overview?id=akkki007_miro](https://sonarcloud.io/project/overview?id=akkki007_miro)
- Configured via `sonar-project.properties` and `.github/workflows/ci.yml` (`SONAR_TOKEN` secret).

## License

MIT — see [LICENSE](LICENSE).
