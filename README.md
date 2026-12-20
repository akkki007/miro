# miro: Night Shift flaky-test hunter

AI agents that work the night shift on your test suite. They rerun the tests
hundreds of times, find the ones that fail only sometimes, fix them, prove each
fix, reject "cheat" fixes, and leave pull requests for you to approve in the
morning.

Built for the Night Shift hackathon with **Tirion** (coding agent, by Sonar) and
**Omega** (durable agent framework, by Future AGI).

## Status

| Part | State |
|---|---|
| Demo repo with planted flaky tests | Done: 7 flaky tests (8–30% failure rate), 23 stable tests |
| Runner tool (`runTests`), flakiness stats, JSONL run log, config | Done, unit tested |
| `flake-check` script | Done |
| CI with typecheck, tests, coverage and SonarQube Cloud scan | Done; scan needs the `SONAR_TOKEN` secret |
| Omega workflow and crash resume | Next |
| Detective, Fixer, Verifier, Gatekeeper, Reporter agents | Planned |
| Morning report and pull requests | Planned |

## How it will work

```
detect (batched reruns) → triage → for each flaky test:
    diagnose → fix → verify (200 reruns) → gate (diff rules + SonarQube)
→ morning report → human approves the pull request
```

The review gate rejects fixes that hide the problem instead of solving it:
skipping the test, adding retries, raising timeouts, adding sleeps, or
loosening assertions.

## Requirements

- Node.js 22.18 or newer (TypeScript runs directly with Node's type stripping)
- npm

## Run it

```bash
npm install
npm test                 # unit tests for the Night Shift code
npm run typecheck
npm run flake-check 50   # rerun the demo repo 50 times, print failure rates
```

`flake-check` writes events to `logs/flake-check.jsonl`.

## Configuration

`nightshift.config.ts`:

| Key | Meaning |
|---|---|
| `repoDir` | Repo under test |
| `runner` | Test runner (`vitest`) |
| `reruns` / `batchSize` | Detection reruns, checkpointed every batch |
| `verifyRuns` | Reruns that a fix must pass |
| `maxFixAttempts` | Fix attempts per test |
| `budgetUsd` | Hard spend limit for model calls |
| `testTimeoutMs` | Timeout for one suite run |

Model keys go in `.env` (see `.env.example`). Never commit real keys.

## Layout

```
src/            Night Shift code (tools, config, scripts)
demo-repo/      Fixture repo with deliberately flaky tests (not analysed by SonarQube)
docs/           Demo answer key, kept away from the agents
landing/        Landing page (static HTML, Tailwind CSS, vanilla JS)
logs/ reports/  Run logs and morning reports
```

## Landing page

`landing/` is a standalone static site: `index.html`, Tailwind CSS v4 and one
small script. It has its own `package.json` and is not part of the root
workspace, the CI test run or the SonarQube analysis.

```bash
cd landing
npm install
npm run preview   # builds to landing/dist and serves http://localhost:4173
```

To host it on Vercel, import this repo and set the project's Root Directory to
`landing`. `landing/vercel.json` sets the build command and output folder.

## SonarQube Cloud setup

1. Import this repo at sonarcloud.io.
2. Check `sonar.organization` and `sonar.projectKey` in `sonar-project.properties` match the project.
3. Add the project token as the `SONAR_TOKEN` repository secret.
4. Switch the project to CI-based analysis (turn off Automatic Analysis).
