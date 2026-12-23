// Usage:
//   node src/cli.ts start  [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--repo <dir>]
//   node src/cli.ts hunt   [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--verify-runs <n>] [--repo <dir>] [--publish-prs] [--publish-issue] [--fixer omega|tirion] [--budget-usd <usd>]
//   node src/cli.ts shift  --hours <h> --interval <45m|1h|90s> [--run-id <id>] [--repo <dir>] [--reruns <n>] [--verify-runs <n>] [--fixer omega|tirion] [--publish-prs] [--budget-usd <usd>]
//   node src/cli.ts resume [<run-id>] [--force]
//   node src/cli.ts status [<run-id>]
//   node src/cli.ts report [<run-id>]
//   node src/cli.ts call   [<run-id>] [--to <phone>] [--again]
//   node src/cli.ts approve [<run-id>] [--by <name>] [--reject --reason <why>]
// Shared options: --state-dir <dir> (default .nightshift), --log-dir <dir> (default runs), --reports-dir <dir> (default reports).
// These folders must be inside the current folder (or the system's temp folder).
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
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
import { assertRunId, latestRun, readJson, runPaths, type RunMeta } from "./runner/runState.ts";
import { DEFAULT_PRICES, pricesFromEnv } from "./agents/budget.ts";
import { keepAwake } from "./tools/keepAwake.ts";
import { formatDoctor, runDoctor } from "./tools/doctor.ts";
import { alertConfigFromEnv } from "./reporter/webhook.ts";
import { callConfigFromEnv } from "./reporter/phoneCall.ts";
import { briefingAudioConfigFromEnv } from "./reporter/briefingAudio.ts";
import { callNow } from "./workflow/callNow.ts";
import { approveNightShift, redactSecrets, resumeNightShift, startNightShift, type NightShiftResult } from "./workflow/nightshift.ts";
import { approvalSentence } from "./reporter/morningReport.ts";
import { userInfo } from "node:os";
import { isShift, loadCycles, parseInterval, resumeShift, startShift, type ShiftResult } from "./workflow/shift.ts";
import { workFolder } from "./tools/paths.ts";
import { logSafe } from "./tools/text.ts";
import config from "../nightshift.config.ts";

const USAGE = `Night Shift: finds, fixes, verifies and gate-checks flaky tests overnight.

  nightshift start  [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--repo <dir>]
  nightshift hunt   [--run-id <id>] [--reruns <n>] [--batch-size <n>] [--verify-runs <n>] [--repo <dir>] [--publish-prs] [--publish-issue] [--fixer omega|tirion] [--budget-usd <usd>]
  nightshift shift  --hours <h> --interval <45m|1h|90s> [--run-id <id>] [--repo <dir>] [--reruns <n>] [--verify-runs <n>] [--fixer omega|tirion] [--publish-prs] [--budget-usd <usd>]
                    An unattended overnight shift: every interval, re-check earlier fixes for regressions,
                    re-detect and hunt new flaky tests, and update runs/history.json.
  nightshift resume [<run-id>] [--force]
  nightshift status [<run-id>]
  nightshift report [<run-id>]
  nightshift approve [<run-id>] [--by <name>] [--reject --reason <why>]
                    Answer a hunt's human approval gate so the run can finish. Approving marks the fixes
                    approved and comments on their PRs; it never merges anything. Decided once per run.
  nightshift call   [<run-id>] [--to <phone>] [--again]
                    Phone the owner now with the run's spoken briefing (the Morning Call). Once per run;
                    --again calls a run that was already called; --to overrides NIGHTSHIFT_CALL_TO.
  nightshift doctor [--online]

Shared options: --state-dir <dir> (default .nightshift), --log-dir <dir> (default runs), --reports-dir <dir> (default reports)
These folders must be inside the current folder (or the system's temp folder).
Without a run id, resume, status, report and call use the most recent run.
Set NIGHTSHIFT_WEBHOOK_URL to post a Slack-compatible summary once a hunt's or shift's report is written.
Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM and NIGHTSHIFT_CALL_TO to phone the owner with a spoken
briefing once it is written (the Morning Call); --no-call turns that off for one hunt, shift or resume.`;

function budgetOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const usd = Number(value);
  if (!Number.isFinite(usd) || usd <= 0) throw new Error(`--budget-usd must be a positive number of dollars, got "${value}"`);
  return usd;
}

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

function printPipelineResult(result: NightShiftResult): number {
  console.log(
    `Night Shift run ${result.runId}: ${result.status} (fixed: ${result.fixed}, rejected: ${result.rejected}, unresolved: ${result.unresolved})`,
  );
  if (existsSync(result.reportPath)) {
    console.log(`Morning report: ${result.reportPath}`);
  }
  console.log(`Run log: ${result.logPath}`);
  if (result.status === "failed") {
    console.error(`Error: ${result.error}`);
    console.error(`Continue with: nightshift resume ${result.runId}`);
    return 1;
  }
  return 0;
}

function printShiftResult(result: ShiftResult): number {
  const fixed = result.cycles.reduce((n, c) => n + c.fixed, 0);
  const regressions = result.cycles.reduce((n, c) => n + c.regressions.length, 0);
  console.log(`Shift ${result.shiftId}: ${result.status} after ${result.cycles.length} cycle(s) (fixed: ${fixed}, regressions caught: ${regressions})`);
  if (existsSync(result.reportPath)) console.log(`Shift report: ${result.reportPath}`);
  console.log(`Shift log: ${result.logPath}`);
  console.log(`History: ${result.historyPath}`);
  if (result.status === "failed") {
    console.error(`Error: ${result.error}`);
    console.error(`Continue with: nightshift resume ${result.shiftId}`);
    return 1;
  }
  return 0;
}

const fixerOption = (value: string | undefined) => (["tirion", "omega"] as const).find((f) => f === value);

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "run-id": { type: "string" },
      reruns: { type: "string" },
      "batch-size": { type: "string" },
      "verify-runs": { type: "string" },
      repo: { type: "string" },
      "state-dir": { type: "string", default: ".nightshift" },
      "log-dir": { type: "string", default: "runs" },
      "reports-dir": { type: "string", default: "reports" },
      "publish-prs": { type: "boolean", default: false },
      "publish-issue": { type: "boolean", default: false },
      fixer: { type: "string" },
      hours: { type: "string" },
      interval: { type: "string", default: "45m" },
      "budget-usd": { type: "string" },
      force: { type: "boolean", default: false },
      online: { type: "boolean", default: false },
      again: { type: "boolean", default: false },
      to: { type: "string" },
      "no-call": { type: "boolean", default: false },
      reject: { type: "boolean", default: false },
      by: { type: "string" },
      reason: { type: "string" },
      via: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, runArg] = positionals;
  if (values.help || command === undefined) {
    console.log(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  // A framework named in the config applies to every test run, including the verifier's; NIGHTSHIFT_RUNNER wins.
  if (config.runner !== "auto" && !process.env.NIGHTSHIFT_RUNNER) process.env.NIGHTSHIFT_RUNNER = config.runner;
  const stateDir = workFolder(values["state-dir"], "state-dir");
  const logDir = workFolder(values["log-dir"], "log-dir");
  const reportsDir = workFolder(values["reports-dir"], "reports-dir");
  const env: DetectionEnv = { stateDir, logDir, force: values.force };
  // NIGHTSHIFT_WEBHOOK_URL (optional): one Slack-compatible post when a hunt's or shift's report is written.
  const alert = alertConfigFromEnv(process.env);
  // TWILIO_* and NIGHTSHIFT_CALL_TO (optional): one Morning Call when a hunt's or shift's report is written.
  const call = values["no-call"] ? {} : callConfigFromEnv(process.env);
  // NIGHTSHIFT_BRIEFING_AUDIO=1 (optional): the same briefing as audio, with a player in the report.
  const briefingAudio = briefingAudioConfigFromEnv(process.env);
  // NIGHTSHIFT_PRICE_INPUT_PER_M / NIGHTSHIFT_PRICE_OUTPUT_PER_M: the model's prices, so the spend cap is real.
  const prices = pricesFromEnv(process.env);
  // A shift keeps the machine awake while it runs (NIGHTSHIFT_KEEP_AWAKE=0 turns that off).
  const awake = process.env.NIGHTSHIFT_KEEP_AWAKE?.trim() === "0" ? {} : { keepAwake: () => keepAwake() };
  if (["hunt", "shift", "resume"].includes(command) && prices === DEFAULT_PRICES) {
    console.warn("Note: the spend cap uses gpt-5-nano prices. Set NIGHTSHIFT_PRICE_INPUT_PER_M and NIGHTSHIFT_PRICE_OUTPUT_PER_M in .env for your model.");
  }
  const pickRun = (): string => {
    const runId = runArg ?? latestRun(stateDir);
    if (!runId) throw new Error(`No run id given and no earlier run found in ${stateDir}`);
    return assertRunId(basename(runId));
  };

  switch (command) {
    case "doctor": {
      const checks = await runDoctor({ online: values.online });
      console.log(formatDoctor(checks));
      return checks.some((check) => check.status === "fail") ? 1 : 0;
    }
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
    case "hunt": {
      const reruns = intOption("reruns", values.reruns) ?? config.reruns;
      const requestedBatch = intOption("batch-size", values["batch-size"]);
      const verifyRuns = intOption("verify-runs", values["verify-runs"]) ?? config.verifyRuns;
      const runConfig = validateConfig({
        ...config,
        repoDir: values.repo ?? config.repoDir,
        reruns,
        batchSize: requestedBatch ?? Math.min(config.batchSize, reruns),
        verifyRuns,
        budgetUsd: budgetOption(values["budget-usd"]) ?? config.budgetUsd,
      });
      const result = await startNightShift(
        runConfig,
        {
          stateDir,
          logDir,
          reportsDir,
          publishPrs: values["publish-prs"],
          publishIssue: values["publish-issue"],
          fixerBackend: fixerOption(values.fixer),
          alert,
          call,
          briefingAudio,
          prices,
          force: values.force,
        },
        values["run-id"],
      );
      return printPipelineResult(result);
    }
    case "shift": {
      const hours = Number(values.hours);
      if (!values.hours || !(hours > 0)) throw new Error("--hours must be a positive number, e.g. --hours 7");
      const reruns = intOption("reruns", values.reruns) ?? config.reruns;
      const requestedBatch = intOption("batch-size", values["batch-size"]);
      const runConfig = validateConfig({
        ...config,
        repoDir: values.repo ?? config.repoDir,
        reruns,
        batchSize: requestedBatch ?? Math.min(config.batchSize, reruns),
        verifyRuns: intOption("verify-runs", values["verify-runs"]) ?? config.verifyRuns,
        budgetUsd: budgetOption(values["budget-usd"]) ?? config.budgetUsd,
      });
      const result = await startShift(
        runConfig,
        { hours, intervalMs: parseInterval(values.interval) },
        {
          stateDir,
          logDir,
          reportsDir,
          publishPrs: values["publish-prs"],
          fixerBackend: fixerOption(values.fixer),
          alert,
          call,
          briefingAudio,
          prices,
          force: values.force,
          ...awake,
        },
        values["run-id"],
      );
      return printShiftResult(result);
    }
    case "resume": {
      const runId = pickRun();
      if (isShift(stateDir, runId)) {
        return printShiftResult(
          await resumeShift(runId, { stateDir, logDir, reportsDir, fixerBackend: fixerOption(values.fixer), force: values.force, alert, call, briefingAudio, prices, ...awake }),
        );
      }
      const paths = runPaths(stateDir, runId);
      if (existsSync(join(paths.dir, "pipeline.json"))) {
        const result = await resumeNightShift(runId, {
          stateDir,
          logDir,
          reportsDir,
          fixerBackend: fixerOption(values.fixer),
          alert,
          call,
          briefingAudio,
          prices,
          force: values.force,
        });
        return printPipelineResult(result);
      }
      return printOutcome(await resumeDetection(runId, env));
    }
    case "status": {
      const runId = pickRun();
      if (isShift(stateDir, runId)) {
        const cycles = loadCycles(stateDir, runId);
        console.log(`Shift ${runId}: ${cycles.length} cycle(s) finished`);
        for (const c of cycles) {
          console.log(`  cycle ${c.cycle} ${c.status} at ${c.startedAt ?? c.scheduledAt}: ${c.flaky} flaky, ${c.fixed} fixed, ${c.skipped} skipped, ${c.regressions.length} regressed${c.error ? ` (${c.error})` : ""}`);
        }
        return 0;
      }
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
      const morningReportPath = join(reportsDir, `${basename(runId)}.md`);
      if (existsSync(morningReportPath)) {
        console.log(`Morning report: ${morningReportPath}`);
        const htmlPath = morningReportPath.replace(/\.md$/, ".html");
        if (existsSync(htmlPath)) console.log(`Open in a browser: ${htmlPath}`);
        return 0;
      }
      const paths = runPaths(stateDir, runId);
      if (!existsSync(paths.summary)) throw new Error(`Run "${runId}" has no report yet. Check it with: nightshift status ${runId}`);
      printReport(readJson<DetectionSummary>(paths.summary));
      return 0;
    }
    case "approve": {
      const runId = pickRun();
      if (isShift(stateDir, runId)) throw new Error(`"${runId}" is a shift; shifts have no approval gate. Approve one of its hunts instead.`);
      const result = await approveNightShift(
        runId,
        { stateDir, logDir, reportsDir, force: values.force },
        { approved: !values.reject, by: values.by ?? userInfo().username, via: values.via === "web" ? "web" : "cli", ...(values.reason ? { reason: values.reason } : {}) },
      );
      if (result.status === "already_decided") {
        console.log(`Run ${runId} was already decided: ${approvalSentence(result.approval)}`);
        return 0;
      }
      return printPipelineResult(result);
    }
    case "call": {
      const runId = pickRun();
      const targetCall = values.to ? { ...call, to: values.to } : call;
      const result = await callNow(runId, { stateDir, logDir, call: targetCall, again: values.again });
      // The command's own output for the person who ran it, not a log line. Anything like a key is masked.
      if (result.briefing) process.stdout.write(`Briefing for ${runId}:\n  ${redactSecrets(logSafe(result.briefing))}\n\n`);
      if (result.state === "placed") {
        console.log(`Calling now (Twilio call ${logSafe(result.callSid ?? "placed")}). On a trial account, press any key when asked.`);
        return 0;
      }
      if (result.state === "skipped") {
        console.log(`Not called: ${logSafe(result.reason)}. Use --again to call this run again.`);
        return 0;
      }
      console.error(`The call failed: ${logSafe(result.error ?? "unknown error")}`);
      console.error("Check the settings with: nightshift doctor --online");
      return 1;
    }
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

try {
  if (existsSync(".env")) process.loadEnvFile(".env");
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
