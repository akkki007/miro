import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { TestFixOutcome } from "../reporter/morningReport.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { applyRun, emptyHistory, fixesToRecheck, handledTests, loadHistory, saveHistory } from "./history.ts";

const stat = (id: string, failureRate = 0.2) => ({ id, runs: 10, failures: failureRate * 10, failureRate, flaky: true });
const outcome = (testId: string, status: TestFixOutcome["status"], extra: Partial<TestFixOutcome> = {}): TestFixOutcome => ({
  testId,
  failureRateBefore: 0.2,
  failuresBefore: 2,
  runsBefore: 10,
  failingSeeds: [],
  status,
  attempts: status === "fixed" ? [{ attempt: 1, branchName: `nightshift/${testId}-1`, status: "passed", diff: "diff --git a b" }] : [],
  finalReason: status,
  ...extra,
});

describe("test history", () => {
  test("records transitions, and applying the same run twice (a resume) changes nothing", () => {
    const h = emptyHistory();
    const run1 = { runId: "c1", at: "2026-12-22T01:00:00Z", summary: { flaky: [stat("a"), stat("b")], alwaysFailing: [], testIds: ["a", "b", "ok"] }, outcomes: [outcome("a", "fixed"), outcome("b", "unresolved")] };
    expect(applyRun(h, run1)).toBe(true);
    expect(applyRun(h, run1)).toBe(false);
    expect(h.tests.a?.transitions.map((t) => `${t.from}>${t.to}`)).toEqual(["null>flaky", "flaky>fixed"]);
    expect(h.tests.a?.fix).toMatchObject({ runId: "c1", branchName: "nightshift/a-1", testIds: ["a"] });
    expect(h.tests.b?.state).toBe("flaky");
    expect(h.tests.ok).toBeUndefined(); // never flaky: not tracked

    // The fix waits for review while the test is still flaky in the code; then it is merged and the test is healthy.
    applyRun(h, { runId: "c2", at: "2026-12-22T02:00:00Z", summary: { flaky: [stat("a"), stat("b")], alwaysFailing: [], testIds: ["a", "b"] }, outcomes: [] });
    expect(h.tests.a?.state).toBe("fixed");
    applyRun(h, { runId: "c3", at: "2026-12-22T03:00:00Z", summary: { flaky: [stat("b")], alwaysFailing: [], testIds: ["a", "b"] }, outcomes: [] });
    expect(h.tests.a?.transitions.at(-1)).toMatchObject({ from: "fixed", to: "healthy", runId: "c3" });
  });

  test("a regression is applied before the run's own outcomes, so a re-fix shows as a second transition", () => {
    const h = emptyHistory();
    applyRun(h, { runId: "c1", at: "t1", summary: { flaky: [stat("a")], alwaysFailing: [], testIds: ["a"] }, outcomes: [outcome("a", "fixed")] });
    applyRun(h, {
      runId: "c2",
      at: "t2",
      regressions: [{ testId: "a", reason: "fix failed 3/4" }],
      summary: { flaky: [stat("a")], alwaysFailing: [], testIds: ["a"] },
      outcomes: [outcome("a", "fixed")],
    });
    expect(h.tests.a?.transitions.map((t) => `${t.to}@${t.runId}`)).toEqual(["flaky@c1", "fixed@c1", "regressed@c2", "fixed@c2"]);
  });

  test("what a shift skips: waiting fixes and dead ends; regressed and transient failures are hunted again", () => {
    const h = emptyHistory();
    applyRun(h, {
      runId: "c1",
      at: "t1",
      summary: { flaky: ["fixed", "stuck", "transient", "back"].map((id) => stat(id)), alwaysFailing: [], testIds: [] },
      outcomes: [
        outcome("fixed", "fixed", { group: { groupId: "g", lead: "fixed", members: ["fixed", "back"] } }),
        outcome("back", "fixed", { group: { groupId: "g", lead: "fixed", members: ["fixed", "back"] } }),
        outcome("stuck", "rejected"),
        outcome("transient", "unresolved", { retryable: true }),
      ],
    });
    applyRun(h, { runId: "c2", at: "t2", regressions: [{ testId: "back", reason: "r" }], summary: null, outcomes: [] });
    expect(handledTests(h).map((x) => `${x.testId}:${x.status}`).sort()).toEqual(["fixed:fixed", "stuck:rejected"]);
    // One re-check per fix branch, not per test.
    expect(fixesToRecheck(h).map((f) => f.testIds)).toEqual([["fixed", "back"]]);
  });

  test("saves atomically and loads an empty history when there is none", () => {
    const path = join(tempDir("ns-history-"), "runs", "history.json");
    expect(loadHistory(path)).toEqual(emptyHistory());
    const h = emptyHistory();
    applyRun(h, { runId: "c1", at: "t1", summary: { flaky: [stat("a")], alwaysFailing: [], testIds: ["a"] }, outcomes: [] });
    saveHistory(path, h);
    expect(loadHistory(path).tests.a?.state).toBe("flaky");
  });
});
