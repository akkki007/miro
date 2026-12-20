import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import type { DetectionSummary } from "./detect.ts";
import { readJson, runPaths } from "./runState.ts";
import { tempDir } from "./testHelpers.ts";

const root = resolve(import.meta.dirname, "../..");
const fixture = join("src", "tools", "__fixtures__", "mini");

const readLog = (path: string): Record<string, unknown>[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

const cli = (args: string[]) => spawn(process.execPath, ["src/cli.ts", ...args], { cwd: root, stdio: "ignore" });

const exited = (child: ReturnType<typeof cli>) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once("exit", (code, signal) => done({ code, signal })),
  );

// The pull-the-plug test: a real CLI process running real Vitest reruns is
// killed with SIGKILL in the middle of a batch, and a second process resumes it.
test("a run killed with SIGKILL resumes without repeating finished batches", { timeout: 120_000 }, async () => {
  const dir = tempDir("ns-crash-");
  const shared = ["--state-dir", join(dir, "state"), "--log-dir", join(dir, "logs")];
  const logPath = join(dir, "logs", "crash-run.jsonl");

  const first = cli(["start", "--run-id", "crash-run", "--repo", fixture, "--reruns", "5", "--batch-size", "1", ...shared]);
  const firstExit = exited(first);

  // Wait until batch 3 has started, so batches 1 and 2 are finished and batch 3 is in flight.
  const deadline = Date.now() + 60_000;
  while (!readLog(logPath).some((e) => e.type === "batch.start" && e.batchIndex === 3)) {
    if (first.exitCode !== null) throw new Error("the run ended before it could be killed");
    if (Date.now() > deadline) throw new Error("the run never reached batch 3");
    await new Promise((wait) => setTimeout(wait, 20));
  }
  first.kill("SIGKILL");
  expect((await firstExit).signal).toBe("SIGKILL");

  const beforeResume = readLog(logPath);
  expect(beforeResume.filter((e) => e.type === "batch.done").map((e) => e.batchIndex)).toEqual([1, 2]);
  expect(existsSync(runPaths(join(dir, "state"), "crash-run").summary)).toBe(false);

  const second = cli(["resume", "crash-run", ...shared]);
  expect((await exited(second)).code).toBe(0);

  const events = readLog(logPath);
  // Every batch finished exactly once across both processes.
  expect(events.filter((e) => e.type === "batch.done").map((e) => e.batchIndex)).toEqual([1, 2, 3, 4, 5]);
  // Only the batch that was in flight when the process died was started twice.
  expect(events.filter((e) => e.type === "batch.start").map((e) => e.batchIndex)).toEqual([1, 2, 3, 3, 4, 5]);
  expect(events.find((e) => e.type === "run.resumed")).toMatchObject({
    resumed_from: { phase: "after_superstep", completedBatches: 2, next: ["batch-00003"] },
    batchesOnDisk: 2,
  });

  const summary = readJson<DetectionSummary>(runPaths(join(dir, "state"), "crash-run").summary);
  expect(summary).toMatchObject({ totalRuns: 5, batches: 5, testsSeen: 2 });
  expect(summary.alwaysFailing).toHaveLength(1);
  expect(summary.flaky).toEqual([]);
});
