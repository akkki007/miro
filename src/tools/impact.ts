/**
 * The cost of flakiness, as an ESTIMATE. Assumptions (shown next to every figure):
 * - tests fail independently, at the rate measured during detection;
 * - every CI run that goes red because of a flaky test is re-run once;
 * - a CI run takes as long as the median local suite run measured during detection.
 */

export const DEFAULT_CI_RUNS_PER_MONTH = 600;

export const IMPACT_ASSUMPTIONS =
  "Estimate: assumes tests fail independently at their measured rate, each red CI run is re-run once, and a CI run takes as long as the median local suite run.";

export interface Offender {
  id: string;
  failureRate: number;
  /** Share of flaky-red builds this test takes part in: failureRate / P(red). */
  shareOfRedBuilds: number;
  /** A verified fix brought this test's rate to 0 in the "after" figures. */
  fixed: boolean;
}

export interface FlakeCost {
  /** Chance a CI run goes red from flaky tests alone. */
  pRed: number;
  redBuildsPerMonth: number;
  /** Null when the suite time is unknown (a run from before timings were recorded). */
  ciHoursPerMonth: number | null;
}

export interface ImpactEstimate {
  estimate: true;
  assumptions: string;
  ciRunsPerMonth: number;
  suiteMs: number | null;
  before: FlakeCost;
  after: FlakeCost;
  saved: { redBuildsPerMonth: number; ciHoursPerMonth: number | null };
  /** Flakiest first. */
  offenders: Offender[];
}

/** P(a run goes red) = 1 − Π(1 − failureRate). */
export function pRed(rates: number[]): number {
  const allPass = rates.reduce((p, r) => p * (1 - Math.min(1, Math.max(0, r))), 1);
  return 1 - allPass;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function cost(rates: number[], suiteMs: number | null, ciRunsPerMonth: number): FlakeCost {
  const p = pRed(rates);
  return {
    pRed: p,
    redBuildsPerMonth: p * ciRunsPerMonth,
    ciHoursPerMonth: suiteMs === null ? null : (p * suiteMs * ciRunsPerMonth) / 3.6e6,
  };
}

/** Before and after: "after" sets every verified fix's failure rate to 0. */
export function estimateImpact(opts: {
  flaky: { id: string; failureRate: number }[];
  suiteMs?: number | null;
  ciRunsPerMonth?: number;
  fixedIds?: Iterable<string>;
}): ImpactEstimate {
  const ciRunsPerMonth = opts.ciRunsPerMonth ?? DEFAULT_CI_RUNS_PER_MONTH;
  const suiteMs = opts.suiteMs ?? null;
  const fixed = new Set(opts.fixedIds ?? []);
  const before = cost(opts.flaky.map((f) => f.failureRate), suiteMs, ciRunsPerMonth);
  const after = cost(opts.flaky.map((f) => (fixed.has(f.id) ? 0 : f.failureRate)), suiteMs, ciRunsPerMonth);
  const offenders = opts.flaky
    .map((f) => ({
      id: f.id,
      failureRate: f.failureRate,
      shareOfRedBuilds: before.pRed > 0 ? f.failureRate / before.pRed : 0,
      fixed: fixed.has(f.id),
    }))
    .sort((a, b) => b.failureRate - a.failureRate || a.id.localeCompare(b.id));
  return {
    estimate: true,
    assumptions: IMPACT_ASSUMPTIONS,
    ciRunsPerMonth,
    suiteMs,
    before,
    after,
    saved: {
      redBuildsPerMonth: before.redBuildsPerMonth - after.redBuildsPerMonth,
      ciHoursPerMonth:
        before.ciHoursPerMonth === null || after.ciHoursPerMonth === null ? null : before.ciHoursPerMonth - after.ciHoursPerMonth,
    },
    offenders,
  };
}

/** "< 1 min", "≈ 12 min" under an hour, else "≈ 3.4 h". */
export function formatCiHours(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 1) return "< 1 min";
  return hours < 1 ? `≈ ${minutes} min` : `≈ ${hours.toFixed(1)} h`;
}
