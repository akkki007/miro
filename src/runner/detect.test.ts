import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { validateConfig, type NightShiftConfig } from "../config.ts";
import { seedFor } from "./batch.ts";
import { resumeDetection, startDetection, type DetectionEnv, type SavedCheckpoint } from "./detect.ts";
import { readJson, runPaths } from "./runState.ts";
import { fakeRunner, tempDir } from "./testHelpers.ts";

const config = (over: Partial<NightShiftConfig> = {}): NightShiftConfig =>
  validateConfig({
    repoDir: "demo-repo",
    runner: "vitest",
    reruns: 10,
    batchSize: 4,
    verifyRuns: 200,
    maxFixAttempts: 3,
    budgetUsd: 5,
    testTimeoutMs: 1_000,
    ...over,
  });

const newEnv = (runTestsFn: DetectionEnv["runTestsFn"]): DetectionEnv => {
  const root = tempDir();
  return { stateDir: join(root, "state"), logDir: join(root, "logs"), runTestsFn };
};

const readLog = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const batchesOf = (events: Record<string, unknown>[], type: string) =>
  events.filter((e) => e.type === type).map((e) => e.batchIndex);

describe("startDetection", () => {
  test("runs every batch once and writes the summary and the run log", async () => {
    const runner = fakeRunner();
    const env = newEnv(runner.fn);
    const outcome = await startDetection(config(), env, "run-a");

    expect(outcome.status).toBe("succeeded");
    expect(runner.calls).toHaveLength(10);
    expect(outcome.summary).toMatchObject({ runId: "run-a", totalRuns: 10, batches: 3, testsSeen: 3 });
    expect(outcome.summary?.alwaysFailing.map((s) => s.id)).toEqual(["broken"]);

    // The fake "flaky" test fails on odd seeds, so the expected count follows from the seeds.
    const seeds = [1, 2, 3].flatMap((b) => [1, 2, 3, 4].map((r) => seedFor("run-a", b, r))).slice(0, 10);
    const oddSeeds = seeds.filter((s) => s % 2 === 1);
    expect(outcome.summary?.flaky).toEqual([
      expect.objectContaining({ id: "flaky", runs: 10, failures: oddSeeds.length, flaky: true }),
    ]);
    expect(outcome.summary?.failingSeeds.flaky).toEqual(oddSeeds.slice(0, 5));

    const events = readLog(outcome.logPath);
    expect(events[0]).toMatchObject({ type: "run.start", runId: "run-a", batchCount: 3 });
    expect(batchesOf(events, "batch.done")).toEqual([1, 2, 3]);
    expect(events.at(-1)).toMatchObject({ type: "run.done", totalRuns: 10, flaky: ["flaky"] });

    const paths = runPaths(env.stateDir, "run-a");
    expect(existsSync(paths.lock)).toBe(false);
    expect(readJson<SavedCheckpoint>(paths.checkpoint).checkpoint.phase).toBe("finished");
  });

  test("refuses to start a run id that already exists", async () => {
    const env = newEnv(fakeRunner().fn);
    await startDetection(config({ reruns: 1, batchSize: 1 }), env, "run-a");
    await expect(startDetection(config(), env, "run-a")).rejects.toThrow("already exists");
  });

  test("handles a run with hundreds of batches", { timeout: 60_000 }, async () => {
    const env = newEnv(fakeRunner().fn);
    const outcome = await startDetection(config({ reruns: 300, batchSize: 1 }), env, "run-big");
    expect(outcome.summary).toMatchObject({ totalRuns: 300, batches: 300 });
  });
});

describe("resumeDetection", () => {
  test("continues after a failed batch without rerunning finished batches", { timeout: 30_000 }, async () => {
    const broken = fakeRunner({ failOn: (batchIndex) => batchIndex === 2 });
    const env = newEnv(broken.fn);
    const failed = await startDetection(config(), env, "run-a");

    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("no report");
    // Batch 1 ran in full; batch 2 was tried twice (one retry) and never got further than its first rerun.
    expect(broken.calls).toEqual(["b1-r1", "b1-r2", "b1-r3", "b1-r4", "b2-r1", "b2-r1"]);

    const fixed = fakeRunner();
    const outcome = await resumeDetection("run-a", { ...env, runTestsFn: fixed.fn });
    expect(outcome.status).toBe("succeeded");
    expect(fixed.calls).toEqual(["b2-r1", "b2-r2", "b2-r3", "b2-r4", "b3-r1", "b3-r2"]);
    expect(outcome.summary).toMatchObject({ totalRuns: 10, batches: 3 });

    const events = readLog(outcome.logPath);
    expect(batchesOf(events, "batch.done")).toEqual([1, 2, 3]);
    expect(events.find((e) => e.type === "run.resumed")).toMatchObject({
      resumed_from: { phase: "failed", completedBatches: 1 },
      batchesOnDisk: 1,
    });
  });

  test("reads a finished batch from disk when its checkpoint was lost", async () => {
    const env = newEnv(fakeRunner().fn);
    await startDetection(config(), env, "run-a");
    const paths = runPaths(env.stateDir, "run-a");
    // As if the process died before any checkpoint reached the disk.
    rmSync(paths.checkpoint);
    rmSync(paths.summary);

    const second = fakeRunner();
    const outcome = await resumeDetection("run-a", { ...env, runTestsFn: second.fn });
    expect(outcome.status).toBe("succeeded");
    expect(second.calls).toEqual([]);
    const events = readLog(outcome.logPath);
    expect(batchesOf(events, "batch.reused")).toEqual([1, 2, 3]);
    expect(events.find((e) => e.type === "run.resumed")).toMatchObject({ resumed_from: null, batchesOnDisk: 3 });
  });

  test("returns the saved summary for a run that already finished", async () => {
    const env = newEnv(fakeRunner().fn);
    const first = await startDetection(config(), env, "run-a");
    const second = fakeRunner();
    const outcome = await resumeDetection("run-a", { ...env, runTestsFn: second.fn });
    expect(outcome.summary).toEqual(first.summary);
    expect(second.calls).toEqual([]);
  });

  test("rejects an unknown run", async () => {
    await expect(resumeDetection("nope", newEnv(fakeRunner().fn))).rejects.toThrow('No run "nope"');
  });
});
