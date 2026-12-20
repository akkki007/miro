import { expect, test } from "vitest";
import { summarize } from "./flakiness.ts";
import type { TestResult } from "./runTests.ts";

const r = (id: string, status: TestResult["status"], failureMessage?: string): TestResult => ({
  id,
  file: "f.test.ts",
  name: id,
  status,
  durationMs: 1,
  ...(failureMessage ? { failureMessage } : {}),
});

test("computes failure rates and flags only intermittent failures as flaky", () => {
  const stats = summarize([
    [r("stable", "passed"), r("flaky", "failed", "boom"), r("broken", "failed"), r("skip", "skipped")],
    [r("stable", "passed"), r("flaky", "passed"), r("broken", "failed"), r("skip", "skipped")],
  ]);

  expect(stats.map((s) => [s.id, s.failureRate, s.flaky])).toEqual([
    ["broken", 1, false],
    ["flaky", 0.5, true],
    ["stable", 0, false],
  ]);
  expect(stats.find((s) => s.id === "flaky")?.sampleFailure).toBe("boom");
});
