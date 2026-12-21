import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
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
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { mergeStats, summarize, type FlakinessStat } from "../tools/flakiness.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { runTests, type TestResult } from "../tools/runTests.ts";
import type { RunTestsFn } from "../runner/batch.ts";
import { assertRunId, readJson, writeJsonAtomic } from "../runner/runState.ts";

export interface VerificationMeta {
  verifyId: string;
  runId: string;
  targetTestId: string;
  /** Every test this fix must make pass (a fingerprint group). Absent in older runs: just targetTestId. */
  targetTestIds?: string[];
  repoDir: string;
  verifyRuns: number;
  batchSize: number;
  batchCount: number;
  failingSeeds: number[];
  /** Other tests already known to be flaky before this fix (excluded from regression checks). */
  knownFlakyTestIds?: string[];
  testTimeoutMs: number;
  failFast: boolean;
  createdAt: string;
}

export interface VerificationFailure {
  testId: string;
  seed: number;
  failureMessage?: string;
}

export interface VerificationBatchResult {
  batchIndex: number;
  runs: number;
  seeds: number[];
  targetPasses: number;
  targetFailures: number;
  otherFailures: VerificationFailure[];
  stats: FlakinessStat[];
  startedAt: string;
  endedAt: string;
  skippedDueToFailFast?: boolean;
}

export interface VerificationSummary {
  verifyId: string;
  runId: string;
  targetTestId: string;
  targetTestIds?: string[];
  repoDir: string;
  passed: boolean;
  totalRuns: number;
  expectedRuns: number;
  targetPasses: number;
  targetFailures: number;
  regressions: string[];
  failingSeedsTested: number[];
  failedSeeds: number[];
  seeds: number[];
  reason: string;
  finishedAt: string;
}

interface SavedVerifyCheckpoint {
  savedAt: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

interface VerifyPaths {
  dir: string;
  meta: string;
  checkpoint: string;
  batchesDir: string;
  reportsDir: string;
  summary: string;
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;

function assertVerifyId(id: string): string {
  if (!SAFE_ID.test(id)) {
    throw new Error(`Invalid verify id "${id}": use letters, digits, underscores and dashes (max 96 chars)`);
  }
  return id;
}

function verifyPaths(stateDir: string, runId: string, verifyId: string): VerifyPaths {
  const dir = join(stateDir, "runs", assertRunId(runId), "verify", assertVerifyId(verifyId));
  return {
    dir,
    meta: join(dir, "meta.json"),
    checkpoint: join(dir, "checkpoint.json"),
    batchesDir: join(dir, "batches"),
    reportsDir: join(dir, "reports"),
    summary: join(dir, "summary.json"),
  };
}

const verifyBatchFile = (paths: VerifyPaths, batchIndex: number): string =>
  join(paths.batchesDir, `batch-${String(batchIndex).padStart(5, "0")}.json`);

function deterministicSeed(verifyId: string, index: number): number {
  const digest = createHash("sha256").update(`verify:${verifyId}:${index}`).digest();
  return digest.readUInt32BE(0) % 2 ** 31;
}

/**
 * Builds the ordered list of shuffle seeds for verification: every recorded
 * failing seed first (deduplicated), followed by deterministic fresh seeds.
 */
export function buildVerifySeeds(verifyId: string, totalRuns: number, failingSeeds: number[] = []): number[] {
  const seeds: number[] = [];
  const seen = new Set<number>();
  for (const s of failingSeeds) {
    if (seeds.length >= totalRuns) break;
    if (Number.isInteger(s) && s >= 0 && !seen.has(s)) {
      seen.add(s);
      seeds.push(s);
    }
  }
  let counter = 1;
  while (seeds.length < totalRuns) {
    const candidate = deterministicSeed(verifyId, counter++);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      seeds.push(candidate);
    }
  }
  return seeds;
}

/** The tests a verification must keep green: a run counts as a pass only when all of them pass. */
const targetsOf = (meta: Pick<VerificationMeta, "targetTestId" | "targetTestIds">): string[] =>
  meta.targetTestIds?.length ? meta.targetTestIds : [meta.targetTestId];

const batchNodeId = (batchIndex: number) => `vbatch-${String(batchIndex).padStart(5, "0")}`;

export function verificationWorkflow(batchCount: number): AgentWorkflow {
  const batches = Array.from({ length: batchCount }, (_, i) =>
    toolStep(batchNodeId(i + 1), "run_verify_batch", {
      arguments: { verifyId: "{{input.verifyId}}", batchIndex: i + 1 },
      retry: { maxAttempts: 2, backoffMs: 1_000 },
    }),
  );
  return defineWorkflow({
    id: "flaky-test-verification",
    name: "Flaky test verification",
    steps: [
      inputStep(),
      ...batches,
      toolStep("summarize", "summarize_verification", { arguments: { verifyId: "{{input.verifyId}}" } }),
      outputStep("final", { inputFrom: "nodes.summarize.content" }),
    ],
  }).workflow;
}

function seedsForBatch(allSeeds: number[], batchSize: number, batchIndex: number): number[] {
  const start = (batchIndex - 1) * batchSize;
  return allSeeds.slice(start, start + batchSize);
}

function hasEarlierFailure(paths: VerifyPaths, batchIndex: number): boolean {
  for (let i = 1; i < batchIndex; i++) {
    const file = verifyBatchFile(paths, i);
    if (!existsSync(file)) continue;
    const prev = readJson<VerificationBatchResult>(file);
    if (prev.targetFailures > 0 || prev.otherFailures.length > 0 || prev.targetPasses < prev.runs) {
      return true;
    }
  }
  return false;
}

function buildVerificationSummary(
  meta: VerificationMeta,
  paths: VerifyPaths,
  now: () => Date,
): VerificationSummary {
  const batches: VerificationBatchResult[] = [];
  for (let i = 1; i <= meta.batchCount; i++) {
    const file = verifyBatchFile(paths, i);
    if (!existsSync(file)) {
      throw new Error(`Cannot summarize verification: batch ${i} of ${meta.batchCount} missing`);
    }
    batches.push(readJson<VerificationBatchResult>(file));
  }

  const executed = batches.filter((b) => !b.skippedDueToFailFast);
  const totalRuns = executed.reduce((sum, b) => sum + b.runs, 0);
  const targetPasses = executed.reduce((sum, b) => sum + b.targetPasses, 0);
  const targetFailures = executed.reduce((sum, b) => sum + b.targetFailures, 0);
  const seeds = executed.flatMap((b) => b.seeds);
  const testedSet = new Set(seeds);
  const failingSeedsTested = meta.failingSeeds.filter((s) => testedSet.has(s));

  const regressionsSet = new Set<string>();
  const failedSeedsSet = new Set<number>();
  for (const b of executed) {
    for (const f of b.otherFailures) {
      regressionsSet.add(f.testId);
      failedSeedsSet.add(f.seed);
    }
  }

  // Also capture seeds where the target test failed or was missing/skipped.
  const merged = mergeStats(executed.map((b) => b.stats));
  const targets = targetsOf(meta);
  if (targetFailures > 0) {
    for (const b of executed) {
      if (b.targetFailures > 0) {
        for (const s of b.seeds) failedSeedsSet.add(s);
      }
    }
  }

  const regressions = [...regressionsSet].sort((a, b) => a.localeCompare(b));
  const targetMissing = targets.some((id) => !merged.some((s) => s.id === id)) || targetPasses < meta.verifyRuns;
  const failedTargets = targets.filter((id) => (merged.find((s) => s.id === id)?.failures ?? 0) > 0);

  let passed = false;
  let reason: string;
  if (targetFailures > 0 && targets.length > 1) {
    reason = `Grouped fix: ${failedTargets.join(", ")} still failed in ${targetFailures} of ${totalRuns} verification rerun(s).`;
  } else if (targetFailures > 0) {
    reason = `Target test failed ${targetFailures} time(s) in ${totalRuns} verification rerun(s).`;
  } else if (regressions.length > 0) {
    reason = `Other test(s) regressed during verification: ${regressions.join(", ")}.`;
  } else if (totalRuns < meta.verifyRuns || targetMissing) {
    reason = `Target test passed ${targetPasses}/${meta.verifyRuns} expected runs (may have been skipped or deleted).`;
  } else {
    passed = true;
    const all = targets.length > 1 ? `All ${targets.length} grouped tests passed` : "Passed";
    reason = `${all} ${targetPasses}/${meta.verifyRuns} shuffled reruns (including ${failingSeedsTested.length} recorded failing seed(s)) with 0 regressions.`;
  }

  return {
    verifyId: meta.verifyId,
    runId: meta.runId,
    targetTestId: meta.targetTestId,
    ...(targets.length > 1 ? { targetTestIds: targets } : {}),
    repoDir: meta.repoDir,
    passed,
    totalRuns,
    expectedRuns: meta.verifyRuns,
    targetPasses,
    targetFailures,
    regressions,
    failingSeedsTested,
    failedSeeds: [...failedSeedsSet],
    seeds,
    reason,
    finishedAt: now().toISOString(),
  };
}

export interface VerifyFixOptions {
  runId: string;
  verifyId: string;
  targetTestId: string;
  /** Verify one fix for several tests: every one must pass every rerun. Defaults to [targetTestId]. */
  targetTestIds?: string[];
  repoDir: string;
  verifyRuns: number;
  batchSize: number;
  failingSeeds?: number[];
  /** Other tests already known to be flaky before this fix (excluded from regression checks). */
  knownFlakyTestIds?: string[];
  testTimeoutMs: number;
  stateDir: string;
  logDir: string;
  /** Stop remaining batches once any failure or regression is detected (default true). */
  failFast?: boolean;
  runTestsFn?: RunTestsFn;
  now?: () => Date;
}

/**
 * Verifies a proposed fix by rerunning the full test suite `verifyRuns` times
 * with shuffled seeds (starting with all recorded failing seeds).
 *
 * Crash-safe & idempotent: if called again with the same `verifyId` after a
 * `SIGKILL`, it resumes from the last Omega checkpoint and never repeats
 * completed batches.
 */
export async function verifyFix(opts: VerifyFixOptions): Promise<VerificationSummary> {
  const now = opts.now ?? (() => new Date());
  const runTestsFn = opts.runTestsFn ?? runTests;
  const failFast = opts.failFast ?? true;
  const paths = verifyPaths(opts.stateDir, opts.runId, opts.verifyId);

  if (existsSync(paths.summary)) {
    return readJson<VerificationSummary>(paths.summary);
  }

  mkdirSync(paths.dir, { recursive: true });
  const log: Logger = createLogger(join(opts.logDir, `${opts.runId}.jsonl`), now);

  let meta: VerificationMeta;
  const isResume = existsSync(paths.meta);
  if (isResume) {
    meta = readJson<VerificationMeta>(paths.meta);
  } else {
    const batchSize = Math.min(opts.batchSize, opts.verifyRuns);
    meta = {
      verifyId: opts.verifyId,
      runId: opts.runId,
      targetTestId: opts.targetTestId,
      ...(opts.targetTestIds && opts.targetTestIds.length > 1 ? { targetTestIds: [...new Set([opts.targetTestId, ...opts.targetTestIds])] } : {}),
      repoDir: opts.repoDir,
      verifyRuns: opts.verifyRuns,
      batchSize,
      batchCount: Math.ceil(opts.verifyRuns / batchSize),
      failingSeeds: opts.failingSeeds ?? [],
      knownFlakyTestIds: opts.knownFlakyTestIds ?? [],
      testTimeoutMs: opts.testTimeoutMs,
      failFast,
      createdAt: now().toISOString(),
    };
    writeJsonAtomic(paths.meta, meta);
    log.append({
      type: "verify.start",
      runId: meta.runId,
      verifyId: meta.verifyId,
      targetTestId: meta.targetTestId,
      targetTestIds: targetsOf(meta),
      verifyRuns: meta.verifyRuns,
      batchCount: meta.batchCount,
      failingSeeds: meta.failingSeeds,
    });
  }

  const allSeeds = buildVerifySeeds(meta.verifyId, meta.verifyRuns, meta.failingSeeds);

  const runVerifyBatch = tool({
    name: "run_verify_batch",
    description: "Run one verification batch of shuffled suite reruns.",
    inputSchema: { verifyId: "string", batchIndex: "number" },
    annotations: { idempotent: true },
    execute: async ({ verifyId, batchIndex }: { verifyId: string; batchIndex: number }) => {
      if (verifyId !== meta.verifyId) {
        throw new Error(`Verification tool called for "${verifyId}" but owns "${meta.verifyId}"`);
      }
      const file = verifyBatchFile(paths, batchIndex);
      if (existsSync(file)) {
        const existing = readJson<VerificationBatchResult>(file);
        log.append({
          type: "verify.batch.reused",
          runId: meta.runId,
          verifyId: meta.verifyId,
          batchIndex,
          runs: existing.runs,
        });
        return {
          batchIndex,
          runs: existing.runs,
          targetPasses: existing.targetPasses,
          targetFailures: existing.targetFailures,
          otherFailures: existing.otherFailures.length,
          reused: true,
          skippedDueToFailFast: Boolean(existing.skippedDueToFailFast),
        };
      }

      if (meta.failFast && hasEarlierFailure(paths, batchIndex)) {
        const skipped: VerificationBatchResult = {
          batchIndex,
          runs: 0,
          seeds: [],
          targetPasses: 0,
          targetFailures: 0,
          otherFailures: [],
          stats: [],
          startedAt: now().toISOString(),
          endedAt: now().toISOString(),
          skippedDueToFailFast: true,
        };
        writeJsonAtomic(file, skipped);
        return {
          batchIndex,
          runs: 0,
          targetPasses: 0,
          targetFailures: 0,
          otherFailures: 0,
          reused: false,
          skippedDueToFailFast: true,
        };
      }

      const started = Date.now();
      const startedAt = now().toISOString();
      const seeds = seedsForBatch(allSeeds, meta.batchSize, batchIndex);
      log.append({
        type: "verify.batch.start",
        runId: meta.runId,
        verifyId: meta.verifyId,
        batchIndex,
        runs: seeds.length,
      });

      const targets = new Set(targetsOf(meta));
      const knownOtherFlaky = new Set((meta.knownFlakyTestIds ?? []).filter((id) => !targets.has(id)));
      const allResults: TestResult[][] = [];
      let targetPasses = 0;
      let targetFailures = 0;
      const otherFailures: VerificationFailure[] = [];

      for (let i = 0; i < seeds.length; i++) {
        const seed = seeds[i];
        const { results, reportPath } = await runTestsFn({
          repoDir: meta.repoDir,
          runId: meta.runId,
          batchId: `v-${meta.verifyId}-b${batchIndex}-r${i + 1}-p${process.pid}`,
          shuffleSeed: seed,
          outputDir: paths.reportsDir,
          timeoutMs: meta.testTimeoutMs,
        });
        rmSync(reportPath, { force: true });
        allResults.push(results);

        // A run passes only when every target passed in it; any target failing fails the run.
        let targetsPassed = 0;
        let targetFailed = false;
        for (const r of results) {
          if (targets.has(r.id)) {
            if (r.status === "passed") targetsPassed += 1;
            else if (r.status === "failed") targetFailed = true;
          } else if (r.status === "failed" && !knownOtherFlaky.has(r.id)) {
            otherFailures.push({ testId: r.id, seed, failureMessage: r.failureMessage });
          }
        }
        if (targetFailed) targetFailures += 1;
        else if (targetsPassed === targets.size) targetPasses += 1;

        if (meta.failFast && (targetFailures > 0 || otherFailures.length > 0)) {
          break;
        }
      }

      const executedSeeds = seeds.slice(0, allResults.length);
      const result: VerificationBatchResult = {
        batchIndex,
        runs: allResults.length,
        seeds: executedSeeds,
        targetPasses,
        targetFailures,
        otherFailures,
        stats: summarize(allResults),
        startedAt,
        endedAt: now().toISOString(),
      };
      writeJsonAtomic(file, result);
      log.append({
        type: "verify.batch.done",
        runId: meta.runId,
        verifyId: meta.verifyId,
        batchIndex,
        runs: result.runs,
        targetPasses,
        targetFailures,
        otherFailures: otherFailures.length,
        durationMs: Date.now() - started,
      });
      return {
        batchIndex,
        runs: result.runs,
        targetPasses,
        targetFailures,
        otherFailures: otherFailures.length,
        reused: false,
        skippedDueToFailFast: false,
      };
    },
  });

  const summarizeVerification = tool({
    name: "summarize_verification",
    description: "Summarize all verification batches into a pass/fail verdict.",
    inputSchema: { verifyId: "string" },
    annotations: { idempotent: true },
    execute: ({ verifyId }: { verifyId: string }) => {
      if (verifyId !== meta.verifyId) {
        throw new Error(`Verification tool called for "${verifyId}" but owns "${meta.verifyId}"`);
      }
      const summary = buildVerificationSummary(meta, paths, now);
      writeJsonAtomic(paths.summary, summary);
      rmSync(paths.reportsDir, { recursive: true, force: true });
      log.append({
        type: "verify.done",
        runId: meta.runId,
        verifyId: meta.verifyId,
        targetTestId: meta.targetTestId,
        passed: summary.passed,
        totalRuns: summary.totalRuns,
        expectedRuns: summary.expectedRuns,
        targetPasses: summary.targetPasses,
        targetFailures: summary.targetFailures,
        regressions: summary.regressions,
        failingSeedsTested: summary.failingSeedsTested,
        reason: summary.reason,
      });
      return {
        passed: summary.passed,
        totalRuns: summary.totalRuns,
        targetPasses: summary.targetPasses,
        targetFailures: summary.targetFailures,
        regressions: summary.regressions.length,
      };
    },
  });

  const tools = new ToolRegistry();
  tools.register(runVerifyBatch);
  tools.register(summarizeVerification);

  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    const saved: SavedVerifyCheckpoint = {
      savedAt: now().toISOString(),
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    };
    writeJsonAtomic(paths.checkpoint, saved);
    log.append({
      type: "verify.checkpoint.saved",
      runId: meta.runId,
      verifyId: meta.verifyId,
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completedNodes: event.checkpoint.completedNodeIds.length,
    });
  };

  const workflow = verificationWorkflow(meta.batchCount);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    maxSupersteps: meta.batchCount + 8,
    onEvent,
  });

  if (isResume && existsSync(paths.checkpoint)) {
    const saved = readJson<SavedVerifyCheckpoint>(paths.checkpoint);
    log.append({
      type: "verify.resumed",
      runId: meta.runId,
      verifyId: meta.verifyId,
      checkpointId: saved.checkpoint.id,
      superstep: saved.checkpoint.superstep,
    });
    await runner.resume(workflow, { input: { verifyId: meta.verifyId } }, {
      checkpoint: saved.checkpoint,
      runId: saved.workflowRunId,
    });
  } else {
    await runner.run(workflow, { input: { verifyId: meta.verifyId } });
  }

  return readJson<VerificationSummary>(paths.summary);
}
