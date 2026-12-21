import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { summarize, type FlakinessStat } from "../tools/flakiness.ts";
import { median } from "../tools/impact.ts";
import type { RunTestsOptions, RunTestsResult, TestResult } from "../tools/runTests.ts";
import { batchFile, readJson, writeJsonAtomic, type RunMeta, type RunPaths } from "./runState.ts";

export type RunTestsFn = (opts: RunTestsOptions) => Promise<RunTestsResult>;

/** One failing suite run. The seed reproduces the exact test order that failed. */
export interface FailedRun {
  seed: number;
  failed: string[];
}

export interface BatchResult {
  batchIndex: number;
  runs: number;
  seeds: number[];
  stats: FlakinessStat[];
  failedRuns: FailedRun[];
  startedAt: string;
  endedAt: string;
  /** Wall time of each suite run, in ms. Absent in batch files written before timings were recorded. */
  runMs?: number[];
  /** Wall time of the whole batch, in ms. */
  wallMs?: number;
}

/**
 * The shuffle seed for one suite run. It depends only on the run id and the
 * position, so a batch that is repeated after a crash uses the same seeds.
 */
export function seedFor(runId: string, batchIndex: number, runIndex: number): number {
  const digest = createHash("sha256").update(`${runId}:${batchIndex}:${runIndex}`).digest();
  return digest.readUInt32BE(0) % 2 ** 31;
}

/** Median wall time of one suite run across batches, in ms. Older batch files have no timings and are skipped. */
export function medianSuiteMs(batches: Pick<BatchResult, "runMs">[]): number | null {
  const m = median(batches.flatMap((b) => b.runMs ?? []));
  return m === null ? null : Math.round(m);
}

/** Batches are 1-based. The last one holds whatever is left of `reruns`. */
export function runsInBatch(meta: Pick<RunMeta, "reruns" | "batchSize">, batchIndex: number): number {
  const before = (batchIndex - 1) * meta.batchSize;
  return Math.max(0, Math.min(meta.batchSize, meta.reruns - before));
}

export interface RunBatchOptions {
  meta: RunMeta;
  paths: RunPaths;
  batchIndex: number;
  runTestsFn: RunTestsFn;
  now?: () => Date;
}

/**
 * Runs one batch of suite reruns and saves its result file. If the file is
 * already there, the batch finished before a crash and is returned as is, so
 * the same batch never counts twice.
 */
export async function runBatch(opts: RunBatchOptions): Promise<{ result: BatchResult; reused: boolean }> {
  const { meta, paths, batchIndex, runTestsFn } = opts;
  const now = opts.now ?? (() => new Date());
  const file = batchFile(paths, batchIndex);
  if (existsSync(file)) return { result: readJson<BatchResult>(file), reused: true };

  const runs = runsInBatch(meta, batchIndex);
  if (runs === 0) throw new Error(`Batch ${batchIndex} is outside the run (${meta.reruns} reruns of ${meta.batchSize})`);

  const startedAt = now().toISOString();
  const seeds: number[] = [];
  const all: TestResult[][] = [];
  const failedRuns: FailedRun[] = [];
  const runMs: number[] = [];
  const batchStart = now().getTime();

  for (let i = 1; i <= runs; i++) {
    const seed = seedFor(meta.runId, batchIndex, i);
    const runStart = now().getTime();
    const { results, reportPath } = await runTestsFn({
      repoDir: meta.repoDir,
      runId: meta.runId,
      // The pid keeps this process's report files apart from those of a test
      // process that outlived a killed Night Shift process.
      batchId: `b${batchIndex}-r${i}-p${process.pid}`,
      shuffleSeed: seed,
      outputDir: paths.reportsDir,
      timeoutMs: meta.testTimeoutMs,
    });
    runMs.push(now().getTime() - runStart);
    rmSync(reportPath, { force: true });
    seeds.push(seed);
    all.push(results);
    const failed = results.filter((r) => r.status === "failed").map((r) => r.id);
    if (failed.length > 0) failedRuns.push({ seed, failed });
  }

  const result: BatchResult = {
    batchIndex,
    runs,
    seeds,
    stats: summarize(all),
    failedRuns,
    startedAt,
    endedAt: now().toISOString(),
    runMs,
    wallMs: now().getTime() - batchStart,
  };
  writeJsonAtomic(file, result);
  return { result, reused: false };
}
