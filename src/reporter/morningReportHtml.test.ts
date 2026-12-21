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
    const evil = "<script>alert(1)</script>";
    const html = renderMorningReportHtml({
      ...input([
        base({ testId: evil, finalReason: "<img src=x onerror=1>" }),
        base({ testId: `${evil}::fixed`, status: "fixed", group: { groupId: "g-1", key: "k", lead: `${evil}::fixed`, members: [`${evil}::fixed`, `<svg onload=1>`] } as never }),
      ]),
      regressions: [{ testId: `<iframe src=x>`, fixedIn: "<b>r0</b>", reason: "<img src=y onerror=2>" }],
      alreadyHandled: [{ testId: "<object data=x>", status: "fixed", runId: "<i>r0</i>" }],
      handoffs: [{ ts: "2026-12-21T01:00:00Z", runId: "r1", type: "agent.handoff", from: "runner", to: "triage", testId: evil, artifact: "<u>x</u>" } as never],
    });
    for (const raw of ["<script>alert(1)", "<img src=x", "<img src=y", "<svg onload", "<iframe", "<object", "<b>r0", "<i>r0", "<u>x"]) {
      expect(html).not.toContain(raw);
    }
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;iframe src=x&gt;");
  });

  test("keeps what went wrong prominent: right after the headline, with crashes, regressions, transient errors and unresolved tests", () => {
    const html = renderMorningReportHtml({
      ...input([
        base({ testId: "t/a.test.ts::transient", status: "unresolved", retryable: true }),
        base({ testId: "t/b.test.ts::stuck", status: "unresolved" }),
        base({ testId: "t/c.test.ts::gated", status: "rejected" }),
      ]),
      resumedAt: ["2026-12-21T03:12:09Z", "2026-12-21T04:50:00Z"],
      regressions: [{ testId: "t/d.test.ts::d", fixedIn: "r0", reason: "Failed 3 of 20 reruns." }],
      budget: { budgetUsd: 5, spentUsd: 5, inputTokens: 1, outputTokens: 1, calls: 40 },
    });
    expect(html).toContain("6 things went wrong");
    expect(html).toContain("The run was killed and resumed 2 times (resumed at 03:12 UTC, 04:50 UTC)");
    expect(html).toContain("1 verified fix stopped holding on newer code.");
    expect(html).toContain("1 test hit a transient error (network, provider or key). Resume will retry them.");
    expect(html).toContain("1 test stayed unresolved after every attempt.");
    expect(html).toContain("1 test had every fix rejected by the Gatekeeper.");
    expect(html).toContain("The model budget ran out ($5.00 of $5.00).");
    const order = ["The headline", "What went wrong", "Needs you first", "What worked"].map((k) => html.indexOf(`<p class="eyebrow">${k}</p>`));
    expect(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1]!))).toBe(true);

    const clean = renderMorningReportHtml({ ...input([base({ status: "fixed" })]), resumesSurvived: 0 });
    expect(clean).toContain("Nothing went wrong in this run.");
  });

  test("puts the agent relay and grouped fixes in the headline", () => {
    const ev = (from: string, to: string, testId: string, back = false) =>
      ({ ts: "2026-12-21T01:00:00Z", runId: "r1", type: "agent.handoff", from, to, testId, artifact: "a", ...(back ? { back } : {}) }) as never;
    const lead = "t/cart.test.ts::book";
    const fixed = base({ testId: lead, status: "fixed", group: { groupId: "g-1", key: "k", lead, members: [lead, "t/cart.test.ts::pen"] } as never });
    const html = renderMorningReportHtml({
      ...input([fixed]),
      handoffs: [
        ev("runner", "triage", lead),
        ev("triage", "detective", lead),
        ev("detective", "fixer", lead),
        ev("fixer", "gatekeeper", lead),
        ev("gatekeeper", "fixer", lead),
        ev("fixer", "gatekeeper", lead),
        ev("gatekeeper", "verifier", lead),
        ev("verifier", "reporter", lead),
      ],
    });
    const headline = html.slice(html.indexOf("The headline"), html.indexOf("What went wrong"));
    expect(headline).toContain("Agent relay");
    expect(headline).toContain(">Detective · 1</span>");
    expect(headline).toContain('<span class="tag warn" title="1 lane reached the Fixer, sent back 1×">Fixer · 1 · 1 sent back</span>');
    expect(headline).toContain('<div class="l2">1 fix resolved 2 tests</div>');
    expect(html).toContain('<section id="handoffs">');
    expect(renderMorningReportHtml(input([fixed]))).not.toContain("Agent relay");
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
    // CI time saved leads the headline, before the fix count; red builds follow in the note.
    expect(saved).toContain('<div class="stats three"><div><div class="n">≈ 10.0 h</div><div class="l">of CI time saved a month</div>');
    expect(saved.indexOf("of CI time saved a month")).toBeLessThan(saved.indexOf("1 fixed"));
    expect(saved).toContain("<b>≈ 300</b> fewer red CI builds a month");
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
