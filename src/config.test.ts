import { describe, expect, test } from "vitest";
import { validateConfig, type NightShiftConfig } from "./config.ts";

const valid: NightShiftConfig = {
  repoDir: "demo-repo",
  runner: "vitest",
  reruns: 300,
  batchSize: 10,
  verifyRuns: 200,
  maxFixAttempts: 3,
  budgetUsd: 5,
  testTimeoutMs: 120_000,
};

describe("validateConfig", () => {
  test("accepts a valid config", () => expect(validateConfig(valid)).toEqual(valid));

  test("rejects a non-object", () => expect(() => validateConfig(null)).toThrow("expected an object"));

  test("lists every problem", () => {
    const bad = { ...valid, repoDir: "", runner: "mocha", reruns: 0, budgetUsd: -1 };
    expect(() => validateConfig(bad)).toThrow(/repoDir[\s\S]*runner[\s\S]*reruns[\s\S]*budgetUsd/);
  });

  test("ciRunsPerMonth is optional, but must be a positive integer when set", () => {
    expect(validateConfig({ ...valid, ciRunsPerMonth: 600 }).ciRunsPerMonth).toBe(600);
    expect(() => validateConfig({ ...valid, ciRunsPerMonth: 0 })).toThrow("ciRunsPerMonth must be a positive integer");
  });

  test("rejects a batch larger than the rerun count", () => {
    expect(() => validateConfig({ ...valid, reruns: 5, batchSize: 10 })).toThrow("batchSize cannot be larger");
  });
});
