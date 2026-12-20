// Usage:
//   node src/cli.ts start  [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--repo <dir>]
//   node src/cli.ts resume [<run-id>] [--force]
//   node src/cli.ts status [<run-id>]
//   node src/cli.ts report [<run-id>]
// Shared options: --state-dir <dir> (default .nightshift), --log-dir <dir> (default logs)
import { existsSync, readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { validateConfig } from "./config.ts";
import {
  resumeDetection,
  startDetection,
  type DetectionEnv,
  type DetectionOutcome,
  type DetectionSummary,
  type SavedCheckpoint,
} from "./runner/detect.ts";
import { latestRun, readJson, runPaths, type RunMeta } from "./runner/runState.ts";
import config from "../nightshift.config.ts";

const USAGE = `Night Shift: finds flaky tests by rerunning the suite, and survives being killed.

  nightshift start  [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--repo <dir>]
  nightshift resume [<run-id>] [--force]
  nightshift status [<run-id>]
  nightshift report [<run-id>]

Shared options: --state-dir <dir> (default .nightshift), --log-dir <dir> (default logs)
Without a run id, resume, status and report use the most recent run.`;

function intOption(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
  return n;
}

const pct = (rate: number) => `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`;

function printReport(summary: DetectionSummary): void {
  console.log(`Run ${summary.runId}: ${summary.totalRuns} suite reruns of ${summary.repoDir}, ${summary.testsSeen} tests seen.`);
  if (summary.flaky.length === 0) {
    console.log("\nNo flaky tests found.");
  } else {
    console.log(`\n${summary.flaky.length} flaky tests (fail sometimes, pass sometimes):\n`);
    console.log("fail rate  failures  test");
    for (const s of summary.flaky) {
      console.log(`${pct(s.failureRate).padStart(9)}  ${`${s.failures}/${s.runs}`.padStart(8)}  ${s.id}`);
    }
  }
  if (summary.alwaysFailing.length > 0) {
    console.log(`\n${summary.alwaysFailing.length} tests failed every time (broken, not flaky):`);
    for (const s of summary.alwaysFailing) console.log(`  ${s.id}`);
  }
}

function printOutcome(outcome: DetectionOutcome): number {
  if (outcome.status === "succeeded" && outcome.summary) {
    printReport(outcome.summary);
    console.log(`\nRun log: ${outcome.logPath}`);
    return 0;
  }
  console.error(`Run ${outcome.runId} failed: ${outcome.error}`);
  console.error(`Fix the cause, then continue with: nightshift resume ${outcome.runId}`);
  console.error(`Run log: ${outcome.logPath}`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "run-id": { type: "string" },
      reruns: { type: "string" },
      "batch-size": { type: "string" },
      repo: { type: "string" },
      "state-dir": { type: "string", default: ".nightshift" },
      "log-dir": { type: "string", default: "logs" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, runArg] = positionals;
  if (values.help || command === undefined) {
    console.log(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  const stateDir = values["state-dir"];
  const env: DetectionEnv = { stateDir, logDir: values["log-dir"], force: values.force };
  const pickRun = (): string => {
    const runId = runArg ?? latestRun(stateDir);
    if (!runId) throw new Error(`No run id given and no earlier run found in ${stateDir}`);
    return runId;
  };

  switch (command) {
    case "start": {
      const reruns = intOption("reruns", values.reruns) ?? config.reruns;
      const requestedBatch = intOption("batch-size", values["batch-size"]);
      const runConfig = validateConfig({
        ...config,
        repoDir: values.repo ?? config.repoDir,
        reruns,
        batchSize: requestedBatch ?? Math.min(config.batchSize, reruns),
      });
      const outcome = await startDetection(runConfig, env, values["run-id"]);
      return printOutcome(outcome);
    }
    case "resume":
      return printOutcome(await resumeDetection(pickRun(), env));
    case "status": {
      const runId = pickRun();
      const paths = runPaths(stateDir, runId);
      if (!existsSync(paths.meta)) throw new Error(`No run "${runId}" in ${stateDir}`);
      const meta = readJson<RunMeta>(paths.meta);
      const done = existsSync(paths.batchesDir) ? readdirSync(paths.batchesDir).filter((f) => f.endsWith(".json")).length : 0;
      const checkpoint = existsSync(paths.checkpoint) ? readJson<SavedCheckpoint>(paths.checkpoint).checkpoint : undefined;
      const state = existsSync(paths.summary) ? "finished" : existsSync(paths.lock) ? "running or killed" : "stopped";
      console.log(`Run ${runId}: ${state}`);
      console.log(`Batches finished: ${done} of ${meta.batchCount} (${meta.batchSize} reruns each, ${meta.reruns} in total)`);
      console.log(
        checkpoint
          ? `Last checkpoint: ${checkpoint.phase} at step ${checkpoint.superstep}, next ${checkpoint.nextNodeIds.join(", ") || "nothing"}`
          : "Last checkpoint: none yet",
      );
      return 0;
    }
    case "report": {
      const runId = pickRun();
      const paths = runPaths(stateDir, runId);
      if (!existsSync(paths.summary)) throw new Error(`Run "${runId}" has no report yet. Check it with: nightshift status ${runId}`);
      printReport(readJson<DetectionSummary>(paths.summary));
      return 0;
    }
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
