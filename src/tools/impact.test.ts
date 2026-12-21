import { describe, expect, test } from "vitest";
import { DEFAULT_CI_RUNS_PER_MONTH, estimateImpact, formatCiHours, median, pRed } from "./impact.ts";

describe("cost of flakiness (estimate)", () => {
  test("P(red) = 1 − Π(1 − rate), clamped to valid rates", () => {
    expect(pRed([])).toBe(0);
    expect(pRed([0.5])).toBe(0.5);
    expect(pRed([0.5, 0.5])).toBeCloseTo(0.75);
    expect(pRed([0.1, 0.2, 0.3])).toBeCloseTo(1 - 0.9 * 0.8 * 0.7);
    expect(pRed([1.5, -1])).toBe(1);
  });

  test("zero flaky tests cost nothing", () => {
    const im = estimateImpact({ flaky: [], suiteMs: 2_000 });
    expect(im.before).toEqual({ pRed: 0, redBuildsPerMonth: 0, ciHoursPerMonth: 0 });
    expect(im.saved).toEqual({ redBuildsPerMonth: 0, ciHoursPerMonth: 0 });
    expect(im.offenders).toEqual([]);
    expect(im.estimate).toBe(true);
    expect(im.ciRunsPerMonth).toBe(DEFAULT_CI_RUNS_PER_MONTH);
  });

  test("hours = P(red) × suite time × CI runs a month; 'after' sets each verified fix to 0", () => {
    const im = estimateImpact({
      flaky: [
        { id: "b", failureRate: 0.2 },
        { id: "a", failureRate: 0.5 },
      ],
      suiteMs: 60_000,
      ciRunsPerMonth: 1_000,
      fixedIds: ["a"],
    });
    expect(im.before.pRed).toBeCloseTo(0.6);
    expect(im.before.redBuildsPerMonth).toBeCloseTo(600);
    expect(im.before.ciHoursPerMonth).toBeCloseTo(10); // 0.6 × 1 min × 1000 runs
    expect(im.after.pRed).toBeCloseTo(0.2);
    expect(im.after.ciHoursPerMonth).toBeCloseTo(20 / 6);
    expect(im.saved.redBuildsPerMonth).toBeCloseTo(400);
    expect(im.saved.ciHoursPerMonth).toBeCloseTo(10 - 20 / 6);
    // Ranked flakiest first; share of red builds = rate / P(red).
    expect(im.offenders.map((o) => [o.id, o.fixed])).toEqual([["a", true], ["b", false]]);
    expect(im.offenders[0]?.shareOfRedBuilds).toBeCloseTo(0.5 / 0.6);
    expect(im.assumptions).toContain("Estimate");
  });

  test("without suite timings (an older run) hours are unknown, but red builds are still estimated", () => {
    const im = estimateImpact({ flaky: [{ id: "a", failureRate: 0.1 }], fixedIds: ["a"] });
    expect(im.suiteMs).toBeNull();
    expect(im.before.ciHoursPerMonth).toBeNull();
    expect(im.saved.ciHoursPerMonth).toBeNull();
    expect(im.saved.redBuildsPerMonth).toBeCloseTo(60);
  });

  test("median and formatting", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(formatCiHours(0.25)).toBe("≈ 15 min");
    expect(formatCiHours(0.001)).toBe("< 1 min");
    expect(formatCiHours(3.44)).toBe("≈ 3.4 h");
  });
});
