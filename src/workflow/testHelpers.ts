/** Test doubles for the Night Shift workflow: a real hunt that ends waiting at the approval gate. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { startNightShift, type NightShiftEnv } from "./nightshift.ts";

/** A model that must not be called: a healthy suite needs no diagnosis or fix. */
export const unusedProvider: ModelProvider = {
  id: "unused",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model call expected");
  },
};

const healthy: RunTestsFn = async (opts) => ({
  results: [{ id: "test/a.test.ts::a", file: "test/a.test.ts", name: "a", status: "passed", durationMs: 2 }],
  reportPath: join(opts.outputDir, "missing.json"),
  exitCode: 0,
});

/** Runs a short hunt over a healthy suite; it stops at the human approval gate. */
export async function waitingHunt(prefix: string, runId: string) {
  const dir = tempDir(prefix);
  let detections = 0;
  const counting: RunTestsFn = async (opts) => {
    detections++;
    return healthy(opts);
  };
  const env: NightShiftEnv = {
    stateDir: join(dir, "state"),
    logDir: join(dir, "logs"),
    reportsDir: join(dir, "reports"),
    runTestsFn: counting,
    fixerBackend: "omega",
    detectiveProvider: unusedProvider,
    fixerProvider: unusedProvider,
    reviewerProvider: unusedProvider,
    now: () => new Date("2026-12-23T07:04:00Z"),
  };
  const config = { repoDir: dir, runner: "vitest" as const, reruns: 2, batchSize: 1, verifyRuns: 2, maxFixAttempts: 1, budgetUsd: 1, testTimeoutMs: 10_000 };
  const result = await startNightShift(config, env, runId);
  if (result.status !== "awaiting_approval") throw new Error(`expected the hunt to wait for approval, got ${result.status}`);
  return { env, detections: () => detections, log: () => readFileSync(join(env.logDir, `${runId}.jsonl`), "utf8") };
}
