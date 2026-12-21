import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { loadHistory } from "../tools/history.ts";
import { loadCycles } from "./shift.ts";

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

// The fixture has no flaky tests, so no model is ever called. The pipeline still wants a key to start,
// and CI has none, so give the child a placeholder (a real key in the environment still wins).
const cli = (args: string[]) =>
  spawn(process.execPath, ["src/cli.ts", ...args], {
    cwd: root,
    stdio: "ignore",
    env: { ...process.env, OPENAI_API_KEY: process.env.OPENAI_API_KEY || "test-key-never-sent", NIGHTSHIFT_KEEP_AWAKE: "0" },
  });

const exited = (child: ReturnType<typeof cli>) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once("exit", (code, signal) => done({ code, signal })),
  );

// The pull-the-plug test for the overnight shift: a real CLI shift is killed with
// SIGKILL while it sleeps between cycles, and a second process resumes it. The
// finished cycle is not run again, and the next cycle runs once.
test("a shift killed with SIGKILL between cycles resumes without repeating a finished cycle", { timeout: 180_000 }, async () => {
  const dir = tempDir("ns-shift-crash-");
  const shared = ["--state-dir", join(dir, "state"), "--log-dir", join(dir, "logs"), "--reports-dir", join(dir, "reports")];
  const logPath = join(dir, "logs", "crash-shift.jsonl");

  // 0.008 h is about 29 s: two cycles, 15 s apart.
  const first = cli(["shift", "--run-id", "crash-shift", "--repo", fixture, "--hours", "0.008", "--interval", "15s", "--reruns", "3", "--batch-size", "1", ...shared]);
  const firstExit = exited(first);

  const deadline = Date.now() + 60_000;
  while (!readLog(logPath).some((e) => e.type === "shift.sleep" && e.cycle === 2)) {
    if (first.exitCode !== null) throw new Error("the shift ended before it could be killed");
    if (Date.now() > deadline) throw new Error("the shift never reached its second cycle");
    await new Promise((wait) => setTimeout(wait, 20));
  }
  first.kill("SIGKILL");
  expect((await firstExit).signal).toBe("SIGKILL");
  expect(loadCycles(join(dir, "state"), "crash-shift").map((c) => c.cycle)).toEqual([1]);

  const second = cli(["resume", "crash-shift", ...shared]);
  expect((await exited(second)).code).toBe(0);

  const events = readLog(logPath);
  expect(events.filter((e) => e.type === "shift.cycle.start").map((e) => e.cycle)).toEqual([1, 2]);
  expect(events.filter((e) => e.type === "shift.cycle.done").map((e) => e.cycle)).toEqual([1, 2]);
  expect(events.some((e) => e.type === "shift.resumed")).toBe(true);
  expect(events.some((e) => e.type === "shift.done")).toBe(true);

  // The first cycle's detection batches ran once each, in the first process only.
  const c1 = readLog(join(dir, "logs", "crash-shift-c1.jsonl"));
  expect(c1.filter((e) => e.type === "batch.done").map((e) => e.batchIndex)).toEqual([1, 2, 3]);

  expect(loadCycles(join(dir, "state"), "crash-shift").map((c) => [c.cycle, c.status])).toEqual([[1, "done"], [2, "done"]]);
  expect(loadHistory(join(dir, "logs", "history.json")).appliedRuns).toEqual(["crash-shift-c1", "crash-shift-c2"]);
  expect(existsSync(join(dir, "reports", "crash-shift.md"))).toBe(true);
});
