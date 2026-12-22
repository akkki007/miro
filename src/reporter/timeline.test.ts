import { describe, expect, test } from "vitest";
import type { HandoffLane } from "../tools/handoff.ts";
import { agentSpans, elapsedClock, idleGaps, laneSegments, TimeAxis, timelineHtml } from "./timeline.ts";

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

describe("agentSpans", () => {
  test("merges each agent's work across tests, gives the Runner detection and the Reporter the end", () => {
    const spans = agentSpans({
      startedAt: iso(0),
      finishedAt: iso(30),
      detectionEnd: iso(4),
      resumedAt: [],
      lanes: [lane([["triage", 4], ["fixer", 6], ["verifier", 10], ["reporter", 20]]), lane([["triage", 4], ["fixer", 6], ["verifier", 12], ["reporter", 25]], "t/b.test.ts::b")],
    });
    expect(spans.get("runner")).toEqual([{ from: at(0), to: at(4) }]);
    expect(spans.get("fixer")).toEqual([{ from: at(6), to: at(12) }]);
    expect(spans.get("verifier")).toEqual([{ from: at(10), to: at(25) }]);
    expect(spans.get("reporter")).toEqual([{ from: at(25), to: at(30) }]);
  });

  test("starts detection at the resume when a crash cut it", () => {
    const spans = agentSpans({ startedAt: iso(0), finishedAt: iso(30), detectionEnd: iso(20), resumedAt: [iso(15)], lanes: [] });
    expect(spans.get("runner")).toEqual([{ from: at(15), to: at(20) }]);
  });
});

describe("timelineHtml", () => {
  test("draws one row per agent, squeezed idle time and crash resumes, with the axis pieces for the playhead", () => {
    const html = timelineHtml({
      startedAt: iso(0),
      finishedAt: iso(120),
      detectionEnd: iso(4),
      detectionLabel: "20 shuffled reruns",
      resumedAt: [iso(100)],
      lanes: [lane([["triage", 4], ["fixer", 6], ["verifier", 110], ["reporter", 118]])],
    });
    expect(html.match(/class="g-row"/g)).toHaveLength(7);
    expect(html).toContain('title="Runner: 20 shuffled reruns, 01:00–01:04 UTC"');
    expect(html).toContain('title="Fixer, 02:40–02:50 UTC"');
    expect(html).toMatch(/<div class="g-stop" data-at="[\d.]+" [^>]*><span>Stopped<br>1 h 34 min<\/span>/);
    expect(html).toContain('title="Resumed at 02:40 UTC"');
    expect(html).toContain("Killed, then resumed from the last checkpoint");
    expect(html).toContain('<b data-elapsed>2<span class="cn">:</span>00<span class="cn">:</span>00</b>');
    const pieces = JSON.parse(/data-pieces="([^"]*)"/.exec(html)![1]!.replaceAll("&quot;", '"')) as number[][];
    expect(pieces[0]![0]).toBe(0);
    expect(pieces.at(-1)![3]).toBe(120 * 60_000);
  });

  test("labels a gap with no resume after it as idle, and leaves test ids out of the chart", () => {
    const evil = "<img src=x onerror=1>";
    const html = timelineHtml({ startedAt: iso(0), finishedAt: iso(60), resumedAt: [], lanes: [lane([["triage", 1], ["fixer", 2], ["verifier", 50]], evil)] });
    expect(html).toContain("Idle<br>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Killed, then resumed");
  });

  test("formats the elapsed clock as h:mm:ss", () => {
    expect(elapsedClock(6_656_063)).toBe("1:50:56");
    expect(elapsedClock(59_000)).toBe("0:00:59");
  });
});
