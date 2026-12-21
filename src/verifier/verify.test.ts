import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import type { RunTestsFn } from "../runner/batch.ts";
import type { TestResult } from "../tools/runTests.ts";
import { buildVerifySeeds, verifyFix } from "./verify.ts";

const mkResult = (id: string, status: TestResult["status"]): TestResult => ({
  id,
  file: "test/flaky/sample.test.ts",
  name: id,
  status,
  durationMs: 2,
  ...(status === "failed" ? { failureMessage: `${id} failed` } : {}),
});

describe("buildVerifySeeds", () => {
  test("includes recorded failing seeds first without duplicates and fills deterministically", () => {
    const seeds1 = buildVerifySeeds("v1", 10, [42, 7, 42, 99]);
    const seeds2 = buildVerifySeeds("v1", 10, [42, 7, 42, 99]);
    expect(seeds1).toEqual(seeds2);
    expect(seeds1).toHaveLength(10);
    expect(seeds1.slice(0, 3)).toEqual([42, 7, 99]);
    expect(new Set(seeds1).size).toBe(10);
  });
});

describe("verifyFix", () => {
  test("passes only when all 200/200 shuffled reruns pass with zero regressions", async () => {
    const dir = tempDir("ns-verify-");
    const seenSeeds: number[] = [];
    const runTestsFn: RunTestsFn = async (opts) => {
      seenSeeds.push(opts.shuffleSeed);
      return {
        results: [mkResult("target::test", "passed"), mkResult("other::test", "passed")],
        reportPath: join(opts.outputDir, "missing.json"),
        exitCode: 0,
      };
    };

    const summary = await verifyFix({
      runId: "run-v1",
      verifyId: "fix-1",
      targetTestId: "target::test",
      repoDir: "demo-repo",
      verifyRuns: 200,
      batchSize: 25,
      failingSeeds: [111, 222, 333],
      testTimeoutMs: 5_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      runTestsFn,
    });

    expect(summary.passed).toBe(true);
    expect(summary.totalRuns).toBe(200);
    expect(summary.targetPasses).toBe(200);
    expect(summary.targetFailures).toBe(0);
    expect(summary.regressions).toEqual([]);
    expect(summary.failingSeedsTested).toEqual([111, 222, 333]);
    expect(seenSeeds).toHaveLength(200);
    expect(seenSeeds.slice(0, 3)).toEqual([111, 222, 333]);

    const logLines = readFileSync(join(dir, "logs", "run-v1.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string });
    expect(logLines.some((e) => e.type === "verify.start")).toBe(true);
    expect(logLines.some((e) => e.type === "verify.done")).toBe(true);
  });

  test("fails when target test fails on one of the recorded failing seeds", async () => {
    const dir = tempDir("ns-verify-fail-");
    const runTestsFn: RunTestsFn = async (opts) => ({
      results: [
        mkResult("target::test", opts.shuffleSeed === 222 ? "failed" : "passed"),
        mkResult("other::test", "passed"),
      ],
      reportPath: join(opts.outputDir, "missing.json"),
      exitCode: opts.shuffleSeed === 222 ? 1 : 0,
    });

    const summary = await verifyFix({
      runId: "run-v2",
      verifyId: "fix-2",
      targetTestId: "target::test",
      repoDir: "demo-repo",
      verifyRuns: 20,
      batchSize: 5,
      failingSeeds: [111, 222],
      testTimeoutMs: 5_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      runTestsFn,
    });

    expect(summary.passed).toBe(false);
    expect(summary.targetFailures).toBe(1);
    expect(summary.totalRuns).toBe(2); // failFast stops right after seed 222
    expect(summary.failedSeeds).toContain(222);
  });

  test("fails when another test regresses", async () => {
    const dir = tempDir("ns-verify-reg-");
    let count = 0;
    const runTestsFn: RunTestsFn = async (opts) => {
      count += 1;
      return {
        results: [
          mkResult("target::test", "passed"),
          mkResult("healthy::test", count === 3 ? "failed" : "passed"),
        ],
        reportPath: join(opts.outputDir, "missing.json"),
        exitCode: count === 3 ? 1 : 0,
      };
    };

    const summary = await verifyFix({
      runId: "run-v3",
      verifyId: "fix-3",
      targetTestId: "target::test",
      repoDir: "demo-repo",
      verifyRuns: 10,
      batchSize: 5,
      testTimeoutMs: 5_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      runTestsFn,
    });

    expect(summary.passed).toBe(false);
    expect(summary.targetFailures).toBe(0);
    expect(summary.regressions).toEqual(["healthy::test"]);
  });

  test("fails when target test was skipped or deleted", async () => {
    const dir = tempDir("ns-verify-skip-");
    const runTestsFn: RunTestsFn = async (opts) => ({
      results: [mkResult("target::test", "skipped"), mkResult("other::test", "passed")],
      reportPath: join(opts.outputDir, "missing.json"),
      exitCode: 0,
    });

    const summary = await verifyFix({
      runId: "run-v4",
      verifyId: "fix-4",
      targetTestId: "target::test",
      repoDir: "demo-repo",
      verifyRuns: 6,
      batchSize: 3,
      testTimeoutMs: 5_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      runTestsFn,
    });

    expect(summary.passed).toBe(false);
    expect(summary.targetPasses).toBe(0);
    expect(summary.reason).toContain("skipped or deleted");
  });

  test("resumes from checkpoint after a mid-run crash without repeating finished batches", async () => {
    const dir = tempDir("ns-verify-resume-");
    const executedBatches: number[] = [];
    let shouldCrash = true;

    const runTestsFn: RunTestsFn = async (opts) => {
      const match = /-b(\d+)-r(\d+)/.exec(opts.batchId);
      const batchIndex = Number(match?.[1] ?? 0);
      const runIndex = Number(match?.[2] ?? 0);
      if (runIndex === 1) executedBatches.push(batchIndex);
      if (shouldCrash && batchIndex === 2) {
        throw new Error("simulated crash on batch 2");
      }
      return {
        results: [mkResult("target::test", "passed")],
        reportPath: join(opts.outputDir, "missing.json"),
        exitCode: 0,
      };
    };

    const common = {
      runId: "run-v5",
      verifyId: "fix-5",
      targetTestId: "target::test",
      repoDir: "demo-repo",
      verifyRuns: 9,
      batchSize: 3,
      testTimeoutMs: 5_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      runTestsFn,
    };

    // First attempt crashes on batch 2 (Omega retries once, still fails, workflow ends failed without summary)
    await expect(verifyFix(common)).rejects.toThrow();
    expect(executedBatches.filter((b) => b === 1)).toHaveLength(1);

    // Second attempt resumes from batch 2 and never reruns batch 1
    shouldCrash = false;
    const summary = await verifyFix(common);
    expect(summary.passed).toBe(true);
    expect(summary.totalRuns).toBe(9);
    expect(executedBatches.filter((b) => b === 1)).toHaveLength(1);
  });

  test("runs real Vitest against demo-repo and confirms healthy test passes", async () => {
    const dir = tempDir("ns-verify-real-");
    const summary = await verifyFix({
      runId: "run-vreal",
      verifyId: "real-healthy",
      targetTestId: "test/healthy/pricing.test.ts::pricing line total multiplies price by quantity",
      repoDir: "demo-repo",
      verifyRuns: 2,
      batchSize: 2,
      failingSeeds: [12345],
      testTimeoutMs: 30_000,
      stateDir: join(dir, "state"),
      logDir: join(dir, "logs"),
      failFast: false,
    });

    expect(summary.totalRuns).toBe(2);
    expect(summary.targetPasses).toBe(2);
    expect(summary.targetFailures).toBe(0);
    expect(summary.failingSeedsTested).toEqual([12345]);
  }, 30_000);
});
