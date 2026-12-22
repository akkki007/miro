import { describe, expect, test } from "vitest";
import type { HandoffLane } from "../tools/handoff.ts";
import { idleGaps, laneLabel, laneSegments, TimeAxis, timelineHtml } from "./timeline.ts";

const T0 = Date.parse("2026-12-21T01:00:00Z");
const at = (min: number) => T0 + min * 60_000;
const iso = (min: number) => new Date(at(min)).toISOString();

const lane = (stages: [HandoffLane["stages"][number]["role"], number][], testId = "t/a.test.ts::a"): HandoffLane => ({
  testId,
  stages: stages.map(([role, min]) => ({ role, ts: iso(min) })),
});

describe("laneSegments", () => {
  test("gives each agent the time from receiving the work to passing it on", () => {
    const segs = laneSegments(lane([["triage", 0], ["detective", 2], ["fixer", 5], ["gatekeeper", 9]]), []);
    expect(segs).toEqual([
      { role: "triage", from: at(0), to: at(2) },
      { role: "detective", from: at(2), to: at(5) },
      { role: "fixer", from: at(5), to: at(9) },
    ]);
  });

  test("starts a stretch at the resume when a crash cut it, and skips stages without a time", () => {
    const l = lane([["fixer", 0], ["gatekeeper", 60]]);
    l.stages.unshift({ role: "detective" });
    expect(laneSegments(l, [at(50)])).toEqual([{ role: "fixer", from: at(50), to: at(60) }]);
  });
});

describe("idleGaps", () => {
  test("finds stretches no work covers, longer than the minimum", () => {
    const busy = [{ from: at(0), to: at(10) }, { from: at(8), to: at(12) }, { from: at(40), to: at(45) }];
    expect(idleGaps(busy, at(0), at(50), 3 * 60_000)).toEqual([
      { from: at(12), to: at(40) },
      { from: at(45), to: at(50) },
    ]);
    expect(idleGaps(busy, at(0), at(46), 3 * 60_000)).toEqual([{ from: at(12), to: at(40) }]);
  });
});

describe("TimeAxis", () => {
  test("squeezes idle gaps to a fixed width and keeps time in order", () => {
    const axis = new TimeAxis(at(0), at(100), [{ from: at(10), to: at(90) }]);
    const gap = axis.pieces.find((p) => p.gap)!;
    expect(gap.w).toBe(8);
    expect(axis.pos(at(0))).toBe(0);
    expect(axis.pos(at(100))).toBe(100);
    // The two busy stretches split the rest evenly: they are equally long.
    expect(axis.pos(at(10))).toBeCloseTo(46);
    expect(axis.pos(at(90))).toBeCloseTo(54);
    const points = [0, 5, 10, 50, 90, 95, 100].map((m) => axis.pos(at(m)));
    expect(points).toEqual([...points].sort((a, b) => a - b));
  });

  test("puts clock labels at the start of each busy stretch, never too close together", () => {
    const axis = new TimeAxis(at(0), at(100), [{ from: at(10), to: at(90) }]);
    const ticks = axis.ticks();
    expect(ticks).toContain(at(0));
    expect(ticks).toContain(at(90));
    const pos = ticks.map((t) => axis.pos(t));
    expect(pos.slice(1).every((p, i) => p - pos[i]! >= 8)).toBe(true);
  });
});

describe("timelineHtml", () => {
  test("draws detection, one row per test, squeezed idle time and crash resumes", () => {
    const html = timelineHtml({
      startedAt: iso(0),
      finishedAt: iso(120),
      detectionEnd: iso(4),
      detectionLabel: "20 reruns",
      resumedAt: [iso(100)],
      lanes: [{ ...laneLabel("t/a.test.ts::cart holds a book", 2), lane: lane([["triage", 4], ["fixer", 6], ["verifier", 110], ["reporter", 118]]), status: "pass" }],
    });
    expect(html).toContain("<b>Detection</b> · 20 reruns");
    expect(html).toContain('<div class="lbl" title="t/a.test.ts::cart holds a book">cart holds a book <span>+1</span></div>');
    expect(html).toContain('class="seg r-verifier"');
    expect(html).toContain('<span class="end pass"');
    expect(html).toMatch(/<div class="gap" [^>]*><span>stopped<br>1 h 34 min<\/span>/);
    expect(html).toContain('title="resumed at 02:40 UTC"');
    expect(html).toContain("Resumed after a crash");
  });

  test("escapes test ids in labels and titles", () => {
    const evil = "<img src=x onerror=1>";
    const { label, title } = laneLabel(`t/x.ts::${evil}`);
    const html = timelineHtml({ startedAt: iso(0), finishedAt: iso(10), detectionLabel: "1 rerun", resumedAt: [], lanes: [{ label, title, lane: lane([["triage", 1], ["fixer", 2]], evil) }] });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=1&gt;");
  });
});
