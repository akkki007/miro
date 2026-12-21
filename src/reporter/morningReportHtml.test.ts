import { describe, expect, test } from "vitest";
import type { MorningReportInput, TestFixOutcome } from "./morningReport.ts";
import { renderMorningReportHtml, reviewCommand } from "./morningReportHtml.ts";

const base = (o: Partial<TestFixOutcome>): TestFixOutcome => ({
  testId: "test/a.test.ts::a",
  failureRateBefore: 0.3,
  failuresBefore: 6,
  runsBefore: 20,
  failingSeeds: [1],
  status: "unresolved",
  attempts: [],
  finalReason: "boom",
  ...o,
});

const input = (outcomes: TestFixOutcome[]): MorningReportInput => ({
  runId: "r1",
  startedAt: "2026-12-21T00:00:00Z",
  finishedAt: "2026-12-21T06:30:00Z",
  detection: { runId: "r1", repoDir: "demo-repo", totalRuns: 300, batches: 30, testsSeen: 30, flaky: outcomes.map((o) => ({ id: o.testId, runs: 300, failures: 9, failureRate: 0.03 })), alwaysFailing: [], failingSeeds: {}, finishedAt: "x" } as never,
  outcomes,
  budget: { budgetUsd: 5, spentUsd: 1.234, inputTokens: 1, outputTokens: 1, calls: 12 },
  resumesSurvived: 2,
  awaitingApproval: true,
});

describe("HTML Morning Report", () => {
  test("shows the headline, failures honestly, and never claims a merge", () => {
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed", pr: { branchName: "nightshift/f-1", number: 7 } as never });
    const html = renderMorningReportHtml(input([fixed, base({ status: "unresolved", finalReason: "Max runtime reached", retryable: true })]));
    expect(html).toContain("1 of 2");
    expect(html).toContain("Nothing was merged.");
    expect(html).toContain("gh pr checkout 7");
    expect(html).toContain("Max runtime reached");
    expect(html).toContain("resume will retry");
    expect(html).toContain("2</div><div class=\"l\">crash resumes survived");
    expect(html).toContain("$1.23");
  });

  test("escapes untrusted text from test names and model output", () => {
    const html = renderMorningReportHtml(input([base({ testId: "<script>alert(1)</script>", finalReason: "<img src=x onerror=1>" })]));
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });

  test("review command is a checkout or diff, never a merge", () => {
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "b", number: 3 } as never }))).toBe("gh pr checkout 3");
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "nightshift/x-1" } as never }))).toBe("git diff main...nightshift/x-1");
    expect(reviewCommand(base({ status: "unresolved" }))).toBeUndefined();
  });
});
