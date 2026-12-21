import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import type { NightShiftConfig } from "../config.ts";
import { mergeStats, type FlakinessStat } from "../tools/flakiness.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { runTests } from "../tools/runTests.ts";
import { medianSuiteMs, runBatch, type BatchResult, type FailedRun, type RunTestsFn } from "./batch.ts";
import {
  acquireLock,
  assertRunId,
  batchFile,
  readJson,
  runPaths,
  setLatestRun,
  writeJsonAtomic,
  type RunMeta,
  type RunPaths,
} from "./runState.ts";

export interface DetectionSummary {
  runId: string;
  repoDir: string;
  totalRuns: number;
  batches: number;
  testsSeen: number;
  flaky: FlakinessStat[];
  alwaysFailing: FlakinessStat[];
  /** Every test id seen. Absent for runs from before it was recorded. */
  testIds?: string[];
  /** Median wall time of one full suite run, in ms. Absent for runs from before timings were recorded. */
  suiteMs?: number;
  /** Up to 5 failing seeds per flaky test, to reproduce the failing order. */
  failingSeeds: Record<string, number[]>;
  finishedAt: string;
}

export interface SavedCheckpoint {
  savedAt: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

export interface DetectionEnv {
  /** Where run state lives (checkpoints, batch results). */
  stateDir: string;
  /** Where the JSONL run log is written. */
  logDir: string;
  /** Replaces the real test runner in unit tests. */
  runTestsFn?: RunTestsFn;
  now?: () => Date;
  /** Take over a lock that a live process holds. */
  force?: boolean;
}

export interface DetectionOutcome {
  runId: string;
  status: "succeeded" | "failed";
  logPath: string;
  summary?: DetectionSummary;
  error?: string;
}

const batchNodeId = (batchIndex: number) => `batch-${String(batchIndex).padStart(5, "0")}`;

/**
 * The detection workflow: one tool step per batch, then a summary step. Steps
 * run in order, one per superstep, and Omega takes a checkpoint after each, so
 * a resume continues at the first batch that has no checkpoint.
 */
export function detectionWorkflow(batchCount: number): AgentWorkflow {
  const batches = Array.from({ length: batchCount }, (_, i) =>
    toolStep(batchNodeId(i + 1), "run_test_batch", {
      arguments: { runId: "{{input.runId}}", batchIndex: i + 1 },
      retry: { maxAttempts: 2, backoffMs: 1_000 },
    }),
  );
  return defineWorkflow({
    id: "flaky-test-detection",
    name: "Flaky test detection",
    steps: [
      inputStep(),
      ...batches,
      toolStep("summarize", "summarize_detection", { arguments: { runId: "{{input.runId}}" } }),
      outputStep("final", { inputFrom: "nodes.summarize.content" }),
    ],
  }).workflow;
}

function buildSummary(meta: RunMeta, paths: RunPaths, now: () => Date): DetectionSummary {
  const results: BatchResult[] = [];
  for (let i = 1; i <= meta.batchCount; i++) {
    const file = batchFile(paths, i);
    if (!existsSync(file)) throw new Error(`Cannot summarize: batch ${i} of ${meta.batchCount} has no result file`);
    results.push(readJson<BatchResult>(file));
  }
  const stats = mergeStats(results.map((r) => r.stats));
  const flaky = stats.filter((s) => s.flaky);
  const failingSeeds: Record<string, number[]> = {};
  const failedRuns: FailedRun[] = results.flatMap((r) => r.failedRuns);
  for (const s of flaky) {
    failingSeeds[s.id] = failedRuns
      .filter((f) => f.failed.includes(s.id))
      .slice(0, 5)
      .map((f) => f.seed);
  }
  // Older batch files have no timings: use whatever runs were timed, or leave suiteMs out.
  const suiteMs = medianSuiteMs(results);
  return {
    runId: meta.runId,
    repoDir: meta.repoDir,
    totalRuns: results.reduce((sum, r) => sum + r.runs, 0),
    batches: results.length,
    testsSeen: stats.length,
    testIds: stats.map((s) => s.id).sort((a, b) => a.localeCompare(b)),
    ...(suiteMs === null ? {} : { suiteMs }),
    flaky,
    alwaysFailing: stats.filter((s) => s.failures === s.runs),
    failingSeeds,
    finishedAt: now().toISOString(),
  };
}

interface RunnerContext {
  meta: RunMeta;
  paths: RunPaths;
  log: Logger;
  runTestsFn: RunTestsFn;
  now: () => Date;
}

function createRunner(ctx: RunnerContext): AgentWorkflowRunner {
  const { meta, paths, log, runTestsFn, now } = ctx;

  const checkRun = (runId: string) => {
    if (runId !== meta.runId) throw new Error(`Tool called for run "${runId}" but this process owns "${meta.runId}"`);
  };

  const runTestBatch = tool({
    name: "run_test_batch",
    description: "Rerun the test suite for one batch and save the per-test pass and fail counts.",
    inputSchema: { runId: "string", batchIndex: "number" },
    // Safe to repeat: a finished batch is read back from its result file.
    annotations: { idempotent: true },
    execute: async ({ runId, batchIndex }: { runId: string; batchIndex: number }) => {
      checkRun(runId);
      const started = Date.now();
      if (!existsSync(batchFile(paths, batchIndex))) {
        log.append({ type: "batch.start", runId, batchIndex, pid: process.pid });
      }
      const { result, reused } = await runBatch({ meta, paths, batchIndex, runTestsFn, now });
      log.append({
        type: reused ? "batch.reused" : "batch.done",
        runId,
        batchIndex,
        runs: result.runs,
        failedRuns: result.failedRuns.length,
        durationMs: reused ? 0 : Date.now() - started,
      });
      // Only counts go into workflow state; the details stay in the batch file.
      return { batchIndex, runs: result.runs, failedRuns: result.failedRuns.length, reused };
    },
  });

  const summarizeDetection = tool({
    name: "summarize_detection",
    description: "Merge every batch result into one flakiness summary.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: ({ runId }: { runId: string }) => {
      checkRun(runId);
      const summary = buildSummary(meta, paths, now);
      writeJsonAtomic(paths.summary, summary);
      rmSync(paths.reportsDir, { recursive: true, force: true });
      return {
        totalRuns: summary.totalRuns,
        testsSeen: summary.testsSeen,
        flaky: summary.flaky.length,
        alwaysFailing: summary.alwaysFailing.length,
        summaryPath: paths.summary,
      };
    },
  });

  const tools = new ToolRegistry();
  tools.register(runTestBatch);
  tools.register(summarizeDetection);

  // Omega awaits onEvent, so each checkpoint is on disk before the next batch starts.
  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    const saved: SavedCheckpoint = {
      savedAt: now().toISOString(),
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    };
    writeJsonAtomic(paths.checkpoint, saved);
    log.append({
      type: "checkpoint.saved",
      runId: meta.runId,
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completedNodes: event.checkpoint.completedNodeIds.length,
    });
  };

  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    // No Omega tool journal: a batch is made safe to repeat by its result file instead.
    journal: false,
    maxSupersteps: meta.batchCount + 8,
    onEvent,
  });
}

function finish(ctx: RunnerContext, output: AgentWorkflowRunOutput): DetectionOutcome {
  const { meta, paths, log } = ctx;
  if (output.status === "succeeded" && existsSync(paths.summary)) {
    const summary = readJson<DetectionSummary>(paths.summary);
    log.append({
      type: "run.done",
      runId: meta.runId,
      totalRuns: summary.totalRuns,
      flaky: summary.flaky.map((s) => s.id),
      alwaysFailing: summary.alwaysFailing.map((s) => s.id),
    });
    return { runId: meta.runId, status: "succeeded", logPath: log.path, summary };
  }
  const failedStep = output.steps.find((s) => s.status === "failed");
  const error = failedStep?.error ?? `workflow ended with status "${output.status}"`;
  log.append({ type: "run.failed", runId: meta.runId, node: failedStep?.nodeId ?? null, error });
  return { runId: meta.runId, status: "failed", logPath: log.path, error };
}

const logFile = (env: DetectionEnv, runId: string) => join(env.logDir, `${runId}.jsonl`);

function context(meta: RunMeta, paths: RunPaths, env: DetectionEnv): RunnerContext {
  return {
    meta,
    paths,
    log: createLogger(logFile(env, meta.runId), env.now),
    runTestsFn: env.runTestsFn ?? runTests,
    now: env.now ?? (() => new Date()),
  };
}

/** Starts a new detection run. Fails if a run with the same id already exists. */
export async function startDetection(
  config: NightShiftConfig,
  env: DetectionEnv,
  runId: string = `run-${randomUUID().slice(0, 8)}`,
): Promise<DetectionOutcome> {
  const paths = runPaths(env.stateDir, assertRunId(runId));
  if (existsSync(paths.meta)) throw new Error(`Run "${runId}" already exists. Use resume to continue it.`);

  const release = acquireLock(paths, env.force);
  try {
    const meta: RunMeta = {
      runId,
      repoDir: config.repoDir,
      reruns: config.reruns,
      batchSize: config.batchSize,
      batchCount: Math.ceil(config.reruns / config.batchSize),
      testTimeoutMs: config.testTimeoutMs,
      createdAt: (env.now ?? (() => new Date()))().toISOString(),
    };
    writeJsonAtomic(paths.meta, meta);
    setLatestRun(env.stateDir, runId);

    const ctx = context(meta, paths, env);
    ctx.log.append({ type: "run.start", ...meta, pid: process.pid });
    const output = await createRunner(ctx).run(detectionWorkflow(meta.batchCount), { input: { runId } });
    return finish(ctx, output);
  } finally {
    release();
  }
}

const countBatchFiles = (paths: RunPaths) =>
  existsSync(paths.batchesDir) ? readdirSync(paths.batchesDir).filter((f) => f.endsWith(".json")).length : 0;

/**
 * Continues a run after a crash or a failure. Batches with a checkpoint are not
 * run again. With no checkpoint at all (killed during the first batch) the
 * workflow starts over, and any batch that did finish is read from its file.
 */
export async function resumeDetection(runId: string, env: DetectionEnv): Promise<DetectionOutcome> {
  const paths = runPaths(env.stateDir, assertRunId(runId));
  if (!existsSync(paths.meta)) throw new Error(`No run "${runId}" in ${env.stateDir}`);
  const meta = readJson<RunMeta>(paths.meta);

  const release = acquireLock(paths, env.force);
  try {
    const ctx = context(meta, paths, env);
    const workflow = detectionWorkflow(meta.batchCount);
    const runner = createRunner(ctx);

    if (!existsSync(paths.checkpoint)) {
      ctx.log.append({
        type: "run.resumed",
        runId,
        pid: process.pid,
        resumed_from: null,
        batchesOnDisk: countBatchFiles(paths),
      });
      return finish(ctx, await runner.run(workflow, { input: { runId } }));
    }

    const saved = readJson<SavedCheckpoint>(paths.checkpoint);
    const { checkpoint } = saved;
    if (checkpoint.phase === "finished" && existsSync(paths.summary)) {
      ctx.log.append({ type: "run.already_finished", runId, pid: process.pid });
      return { runId, status: "succeeded", logPath: ctx.log.path, summary: readJson<DetectionSummary>(paths.summary) };
    }
    ctx.log.append({
      type: "run.resumed",
      runId,
      pid: process.pid,
      resumed_from: {
        checkpointId: checkpoint.id,
        phase: checkpoint.phase,
        superstep: checkpoint.superstep,
        completedBatches: checkpoint.completedNodeIds.filter((id) => id.startsWith("batch-")).length,
        next: [...checkpoint.nextNodeIds],
      },
      batchesOnDisk: countBatchFiles(paths),
    });
    const output = await runner.resume(workflow, { input: { runId } }, { checkpoint, runId: saved.workflowRunId });
    return finish(ctx, output);
  } finally {
    release();
  }
}
