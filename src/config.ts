import { isRunnerName, RUNNERS, type RunnerName } from "./tools/runners.ts";

export interface NightShiftConfig {
  /** Directory of the repo under test, relative to the Night Shift root. */
  repoDir: string;
  /** Test framework: "auto" detects it from the repo's files (see src/tools/runners.ts). */
  runner: "auto" | RunnerName;
  /** How many full-suite reruns the Runner performs to detect flaky tests. */
  reruns: number;
  /** Reruns per batch; a checkpoint is written after every batch. */
  batchSize: number;
  /** Reruns used to verify a fix. */
  verifyRuns: number;
  /** Fix attempts per flaky test before it is marked rejected. */
  maxFixAttempts: number;
  /** Hard spend limit for model calls, in USD. */
  budgetUsd: number;
  /** Per test-command timeout, in milliseconds. */
  testTimeoutMs: number;
  /** CI runs of this suite per month, for the cost-of-flakiness estimate (default 600). */
  ciRunsPerMonth?: number;
}

export const defineConfig = (config: NightShiftConfig): NightShiftConfig => config;

const positiveInt = (value: unknown) => Number.isInteger(value) && (value as number) > 0;

/** Returns the config if valid, otherwise throws listing every problem. */
export function validateConfig(raw: unknown): NightShiftConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid Night Shift config: expected an object");
  }
  const c = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (typeof c.repoDir !== "string" || c.repoDir.length === 0) errors.push("repoDir must be a non-empty string");
  if (c.runner !== "auto" && !isRunnerName(c.runner)) errors.push(`runner must be "auto" or one of ${RUNNERS.join(", ")}`);
  for (const key of ["reruns", "batchSize", "verifyRuns", "maxFixAttempts", "testTimeoutMs"] as const) {
    if (!positiveInt(c[key])) errors.push(`${key} must be a positive integer`);
  }
  if (c.ciRunsPerMonth !== undefined && !positiveInt(c.ciRunsPerMonth)) errors.push("ciRunsPerMonth must be a positive integer");
  if (typeof c.budgetUsd !== "number" || !(c.budgetUsd > 0)) errors.push("budgetUsd must be a positive number");
  if (positiveInt(c.batchSize) && positiveInt(c.reruns) && (c.batchSize as number) > (c.reruns as number)) {
    errors.push("batchSize cannot be larger than reruns");
  }

  if (errors.length > 0) throw new Error(`Invalid Night Shift config:\n- ${errors.join("\n- ")}`);
  return c as unknown as NightShiftConfig;
}
