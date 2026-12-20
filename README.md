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
| Detection Runner on Omega (`nightshift start`), a checkpoint after every batch | Done, unit tested |
| Crash resume (`nightshift resume`) | Done; a test kills a real run with `SIGKILL` and resumes it |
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

### Detection run

```bash
npm run nightshift -- start                              # reruns and batch size from nightshift.config.ts
npm run nightshift -- start --reruns 40 --batch-size 5   # a short run
npm run nightshift -- status                             # batches finished, last checkpoint
npm run nightshift -- report                             # failure-rate table of the latest run
```

The run is an Omega workflow with one step per batch of reruns. After every
batch Omega takes a checkpoint, and Night Shift saves it to
`.nightshift/runs/<run-id>/checkpoint.json` before the next batch starts. Each
batch also saves its counts to its own file. Every event goes to
`logs/<run-id>.jsonl`.

### Pull the plug

```bash
npm run nightshift -- start --run-id demo --reruns 40 --batch-size 5
# in another terminal, while it runs:
pkill -9 -f "src/cli.ts start"
npm run nightshift -- status demo    # shows the last checkpoint
npm run nightshift -- resume demo    # continues at the first unfinished batch
```

What a resume guarantees, and what it does not:

- A batch that has a checkpoint is never run again.
- The batch that was running when the process died starts again from its first
  rerun, with the same shuffle seeds. Its earlier partial work is discarded, so
  no rerun is counted twice.
- If the process dies after a batch saved its file but before the checkpoint
  reached the disk, the resumed batch reads the file instead of rerunning.
- The log shows it: `run.resumed` carries `resumed_from` (checkpoint, step,
  finished batches), and every batch has exactly one `batch.done` line.
- Only one process may own a run. A lock left by a dead process is taken over.
  After a reboot another program can hold the old process id; pass `--force` then.

The checkpoint file grows with the number of batches (about 1 MB at 1,000
batches), so for a long run raise `batchSize` instead of the batch count.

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
src/            Night Shift code: runner/ (Omega workflow, checkpoints, resume), tools/, cli.ts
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
