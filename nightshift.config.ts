import { defineConfig, validateConfig } from "./src/config.ts";

export default validateConfig(
  defineConfig({
    repoDir: "demo-repo",
    // "auto" detects the framework; or one of vitest, jest, pytest, go, maven.
    runner: "auto",
    reruns: 300,
    batchSize: 10,
    verifyRuns: 200,
    maxFixAttempts: 3,
    budgetUsd: 5,
    testTimeoutMs: 120_000,
    // For the cost-of-flakiness estimate: how often CI runs this suite.
    ciRunsPerMonth: 600,
  }),
);
