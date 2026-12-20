import type { TestResult } from "./runTests.ts";

export interface FlakinessStat {
  id: string;
  runs: number;
  failures: number;
  failureRate: number;
  /** Failed at least once and passed at least once. */
  flaky: boolean;
  sampleFailure?: string;
}

/** Aggregates many suite runs into per-test failure rates, flakiest first. */
export function summarize(runs: TestResult[][]): FlakinessStat[] {
  const stats = new Map<string, FlakinessStat>();
  for (const run of runs) {
    for (const r of run) {
      if (r.status === "skipped") continue;
      const s = stats.get(r.id) ?? { id: r.id, runs: 0, failures: 0, failureRate: 0, flaky: false };
      s.runs += 1;
      if (r.status === "failed") {
        s.failures += 1;
        s.sampleFailure ??= r.failureMessage;
      }
      stats.set(r.id, s);
    }
  }
  return [...stats.values()]
    .map((s) => ({ ...s, failureRate: s.failures / s.runs, flaky: s.failures > 0 && s.failures < s.runs }))
    .sort((a, b) => b.failureRate - a.failureRate || a.id.localeCompare(b.id));
}
