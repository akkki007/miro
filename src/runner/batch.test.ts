import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { medianSuiteMs, runBatch, runsInBatch, seedFor, type BatchResult, type RunTestsFn } from "./batch.ts";
import { batchFile, readJson, runPaths } from "./runState.ts";
import { fakeRunner, meta, tempDir } from "./testHelpers.ts";

describe("seedFor", () => {
  test("is the same for the same position and differs across positions", () => {
    expect(seedFor("run-a", 2, 3)).toBe(seedFor("run-a", 2, 3));
    const seeds = new Set([seedFor("run-a", 1, 1), seedFor("run-a", 1, 2), seedFor("run-a", 2, 1), seedFor("run-b", 1, 1)]);
    expect(seeds.size).toBe(4);
    for (const seed of seeds) {
      expect(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 31).toBe(true);
    }
  });
});

test("runsInBatch gives the last batch the remainder", () => {
  const m = { reruns: 10, batchSize: 4 };
  expect([1, 2, 3, 4].map((i) => runsInBatch(m, i))).toEqual([4, 4, 2, 0]);
});

describe("runBatch", () => {
  test("runs every rerun, saves the counts and records failing seeds", async () => {
    const paths = runPaths(tempDir(), "run-a");
    const runner = fakeRunner();
    const { result, reused } = await runBatch({ meta: meta(), paths, batchIndex: 3, runTestsFn: runner.fn });

    expect(reused).toBe(false);
    expect(runner.calls).toEqual(["b3-r1", "b3-r2"]);
    expect(result.runs).toBe(2);
    expect(result.seeds).toEqual([seedFor("run-a", 3, 1), seedFor("run-a", 3, 2)]);
    expect(result.stats.find((s) => s.id === "broken")).toMatchObject({ runs: 2, failures: 2, flaky: false });
    expect(result.stats.find((s) => s.id === "steady")).toMatchObject({ runs: 2, failures: 0 });
    // "broken" fails in every run, so every run is a failed run with its seed.
    expect(result.failedRuns.map((f) => f.seed)).toEqual(result.seeds);
    expect(readJson<BatchResult>(batchFile(paths, 3))).toEqual(result);
  });

  test("records the wall time of every suite run and of the batch", async () => {
    const paths = runPaths(tempDir(), "run-a");
    let t = 0;
    const now = () => new Date((t += 500)); // every clock read advances 0.5 s
    const { result } = await runBatch({ meta: meta(), paths, batchIndex: 3, runTestsFn: fakeRunner().fn, now });
    expect(result.runMs).toEqual([500, 500]);
    expect(result.wallMs).toBeGreaterThan(0);
  });

  test("median suite time skips older batch files that have no timings", () => {
    expect(medianSuiteMs([{ runMs: [900, 1_100] }, {}, { runMs: [1_000] }])).toBe(1_000);
    expect(medianSuiteMs([{}, {}])).toBeNull();
  });

  test("returns a finished batch from its file without running tests again", async () => {
    const paths = runPaths(tempDir(), "run-a");
    const first = fakeRunner();
    const { result } = await runBatch({ meta: meta(), paths, batchIndex: 1, runTestsFn: first.fn });

    const second = fakeRunner();
    const again = await runBatch({ meta: meta(), paths, batchIndex: 1, runTestsFn: second.fn });
    expect(again).toEqual({ result, reused: true });
    expect(second.calls).toEqual([]);
  });

  test("deletes each raw report once its results are counted", async () => {
    const paths = runPaths(tempDir(), "run-a");
    const reports: string[] = [];
    const runTestsFn: RunTestsFn = async (opts) => {
      mkdirSync(opts.outputDir, { recursive: true });
      const reportPath = join(opts.outputDir, `${opts.batchId}.json`);
      writeFileSync(reportPath, "{}");
      reports.push(reportPath);
      return { results: [], reportPath, exitCode: 0 };
    };
    await runBatch({ meta: meta(), paths, batchIndex: 1, runTestsFn });
    expect(reports).toHaveLength(4);
    expect(reports.some((path) => existsSync(path))).toBe(false);
  });

  test("leaves no batch file when a rerun throws", async () => {
    const paths = runPaths(tempDir(), "run-a");
    const runner = fakeRunner({ failOn: () => true });
    await expect(runBatch({ meta: meta(), paths, batchIndex: 1, runTestsFn: runner.fn })).rejects.toThrow("no report");
    expect(existsSync(batchFile(paths, 1))).toBe(false);
  });

  test("rejects a batch index past the end of the run", async () => {
    const paths = runPaths(tempDir(), "run-a");
    await expect(runBatch({ meta: meta(), paths, batchIndex: 4, runTestsFn: fakeRunner().fn })).rejects.toThrow(
      "outside the run",
    );
  });
});
