import { describe, expect, test } from "vitest";
import type { MorningReportInput, TestFixOutcome } from "./morningReport.ts";
import { estimateImpact } from "../tools/impact.ts";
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

  test("shows the agent hand-off timeline, escaping test ids and artifacts", () => {
    const ev = (from: string, to: string, artifact: string, testId = "t/fixed.test.ts::f") =>
      ({ ts: "2026-12-21T01:00:00Z", runId: "r1", type: "agent.handoff", from, to, testId, artifact }) as never;
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed" });
    const html = renderMorningReportHtml({
      ...input([fixed]),
      handoffs: [
        ev("runner", "triage", "summary.json"),
        ev("fixer", "gatekeeper", "diff"),
        ev("gatekeeper", "fixer", "<b>rejected</b>"),
        ev("fixer", "gatekeeper", "diff"),
        ev("gatekeeper", "verifier", "ok"),
        ev("verifier", "reporter", "verified 20/20"),
        ev("runner", "triage", "x", "<script>bad()</script>"),
      ],
    });
    expect(html).toContain("7 hand-offs, 1 sent back for another try");
    expect(html).toContain('<span class="tag fixed" title="verified 20/20">Reporter</span>');
    expect(html).toContain('<i>↩</i><span class="tag warn" title="&lt;b&gt;rejected&lt;/b&gt;">Fixer</span>');
    expect(html).not.toContain("<script>bad()");
    expect(html).not.toContain("<b>rejected");
    expect(renderMorningReportHtml(input([fixed]))).toContain("No agent hand-offs were logged");
  });

  test("shows the cost of flakiness as a labelled estimate: saved after fixes, lost before any", () => {
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed" });
    const withImpact = (fixedIds: string[]) =>
      renderMorningReportHtml({
        ...input([fixed]),
        impact: estimateImpact({ flaky: [{ id: fixed.testId, failureRate: 0.5 }], suiteMs: 120_000, ciRunsPerMonth: 600, fixedIds }),
      });
    const saved = withImpact([fixed.testId]);
    expect(saved).toContain('<div class="n">≈ 300</div><div class="l">fewer red CI builds a month</div>');
    expect(saved).toContain('<div class="n">≈ 10.0 h</div><div class="l">of CI time saved a month</div>');
    expect(saved).toContain("50% of CI runs go red from flakes, 0% after these fixes");
    expect(saved).toContain("Estimate: assumes tests fail independently");
    expect(withImpact([])).toContain("of CI time lost to re-runs a month");
    expect(renderMorningReportHtml(input([fixed]))).not.toContain("red CI builds");
  });

  test("review command is a checkout or diff, never a merge", () => {
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "b", number: 3 } as never }))).toBe("gh pr checkout 3");
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "nightshift/x-1" } as never }))).toBe("git diff main...nightshift/x-1");
    expect(reviewCommand(base({ status: "unresolved" }))).toBeUndefined();
  });
});
