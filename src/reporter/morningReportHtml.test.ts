import { describe, expect, test } from "vitest";
import type { AttemptOutcome, MorningReportInput, TestFixOutcome } from "./morningReport.ts";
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
  detection: { runId: "r1", repoDir: "C:\\work\\demo-repo", totalRuns: 300, batches: 30, testsSeen: 30, flaky: outcomes.map((o) => ({ id: o.testId, runs: 300, failures: 9, failureRate: 0.03 })), alwaysFailing: [], failingSeeds: {}, finishedAt: "x" } as never,
  outcomes,
  budget: { budgetUsd: 5, spentUsd: 1.234, inputTokens: 1, outputTokens: 1, calls: 12 },
  resumesSurvived: 2,
  awaitingApproval: true,
});

const verification = (v: Partial<NonNullable<AttemptOutcome["verification"]>>) =>
  ({ expectedRuns: 20, totalRuns: 20, targetPasses: 20, targetFailures: 0, regressions: [], failingSeedsTested: [], ...v }) as never;

/** The page as a reader sees it: tags gone, blocks separated by one space. */
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<\/?(?:div|p|li|ul|ol|h[1-6]|section|header|footer|main|article|figure|figcaption|tr|td|th|br)\b[^>]*>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");

const headlineOf = (html: string) => text(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "").trim();

describe("HTML Morning Report", () => {
  test("states the finding as the headline, shows failures honestly, and never claims a merge", () => {
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed", pr: { branchName: "nightshift/f-1", number: 7 } as never });
    const html = renderMorningReportHtml(input([fixed, base({ status: "unresolved", finalReason: "Max runtime reached", retryable: true })]));
    const page = text(html);
    expect(html).toContain('<p class="paper">The Morning Report</p>');
    expect(headlineOf(html)).toBe("One flaky test fixed and proven. One still needs you.");
    expect(page).toContain("While you slept, miro reran demo-repo 300 times in shuffled order");
    expect(html).toContain('<b title="C:\\work\\demo-repo">demo-repo</b>');
    expect(page).toContain("Nothing was merged.");
    expect(html).toContain("gh pr checkout 7");
    expect(page).toContain("Why it stopped. Max runtime reached");
    expect(page).toContain("Transient: resume will retry this");
    expect(page).toContain("2 Crash resumes survived picked up from the last checkpoint each time");
    expect(page).toContain("The whole night cost $1.23.");
    expect(html).not.toMatch(/git merge|gh pr merge/);
  });

  test("words the headline for every result", () => {
    const fixed = (id: string) => base({ testId: id, status: "fixed" });
    const headline = (outcomes: TestFixOutcome[]) => headlineOf(renderMorningReportHtml(input(outcomes)));
    expect(headline([fixed("t/a::a")])).toBe("One flaky test, fixed and proven.");
    expect(headline([fixed("t/a::a"), fixed("t/b::b")])).toBe("Both flaky tests fixed and proven.");
    expect(headline([fixed("t/a::a"), fixed("t/b::b"), fixed("t/c::c")])).toBe("All three flaky tests fixed and proven.");
    expect(headline([base({ testId: "t/a::a" }), base({ testId: "t/b::b" })])).toBe("No fix held tonight. Two flaky tests still need you.");
    expect(headline([])).toBe("No flaky tests tonight.");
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

  test("keeps what went wrong beside the headline, before any section: crashes, regressions, transient errors and unresolved tests", () => {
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
    const page = text(html);
    expect(page).toContain("Six things went wrong");
    expect(page).toContain("The run was killed and resumed 2 times (resumed at 03:12 UTC, 04:50 UTC).");
    // Times are tagged so the page can show them in the reader's own time zone.
    expect(html).toContain('<time datetime="2026-12-21T03:12:09Z" data-clock>03:12 UTC</time>');
    expect(page).toContain("1 verified fix stopped holding on newer code.");
    expect(page).toContain("d, fixed in r0: Failed 3 of 20 reruns.");
    expect(page).toContain("1 test hit a transient error (network, provider or key). Resume will retry them.");
    expect(page).toContain("1 test stayed unresolved after every attempt.");
    expect(page).toContain("1 test had every fix rejected by the Gatekeeper.");
    expect(page).toContain("The model budget ran out ($5.00 of $5.00).");
    const order = [html.indexOf("<h1"), html.indexOf('<div class="wrong">'), html.indexOf('class="figs"'), html.indexOf('<section class="sec"')];
    expect(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1]!))).toBe(true);

    const clean = renderMorningReportHtml({ ...input([base({ status: "fixed" })]), resumesSurvived: 0 });
    expect(text(clean)).toContain("Nothing went wrong in this run.");
  });

  test("shows the proof as one dot per run: detection's failures, then verification in order with skipped runs hollow", () => {
    const fixed = base({
      testId: "t/fixed.test.ts::f",
      status: "fixed",
      attempts: [{ attempt: 1, branchName: "nightshift/f-1", status: "passed", verification: verification({ failingSeedsTested: [4, 9] }) }],
    });
    const stuck = base({
      testId: "t/stuck.test.ts::s",
      failuresBefore: 2,
      attempts: [{ attempt: 1, branchName: "nightshift/s-1", status: "failed_verification", verification: verification({ totalRuns: 4, targetPasses: 3, targetFailures: 1 }) }],
    });
    const html = renderMorningReportHtml(input([stuck, fixed]));
    const page = text(html);
    expect(html).toContain('aria-label="6 of 20 runs failed"><i class="f"></i>');
    expect(page).toContain("20 of 20 shuffled reruns passed, including the 2 orders that failed before");
    expect(page).toContain("Failed 1 of 4 reruns; the other 16 planned runs were skipped.");
    expect(page).toContain("Why it stopped. The fix did not hold. The last one: failed 1 of 4 reruns; the other 16 planned runs were skipped.");
    const stuckDots = /aria-label="3 passed, 1 failed, 16 not run, of 20 planned">(.*?)<\/span>/.exec(html)?.[1] ?? "";
    expect(stuckDots).toBe(`${"<i></i>".repeat(3)}<i class="f"></i>${'<i class="s"></i>'.repeat(16)}`);
    // The lead picture: one row per flaky test, most failures first, its outcome in words.
    const picture = text(html.slice(html.indexOf("data-ba>"), html.indexOf("</figure>")));
    expect(picture).toMatch(/fNo cause found.*Fixed.*sNo cause found.*Needs you/);
  });

  test("shows each change the Gatekeeper turned back, with the rule in plain words and the reviewer's reason without its source tag", () => {
    const gate = { approved: false, violations: [{ rule: "no-added-sleep", message: "sleep(500) added" }], reasons: ["[intent-review:src/jobs.ts] It waits instead of fixing the race."] };
    const o = base({
      testId: "t/jobs.test.ts::job",
      status: "fixed",
      attempts: [
        { attempt: 1, branchName: "b1", status: "rejected_by_gate", gate: gate as never, diff: "diff --git a/t.ts b/t.ts\n--- a/t.ts\n+++ b/t.ts\n@@ -1,1 +1,2 @@\n a\n+await sleep(500)\n" },
        { attempt: 2, branchName: "b2", status: "passed", verification: verification({}) },
      ],
    });
    const html = renderMorningReportHtml(input([o]));
    const page = text(html);
    expect(page).toContain("The Gatekeeper turned back one change.");
    expect(html).toMatch(/<span class="st fail" title="sleep\(500\) added"><svg[^>]*>.*?<\/svg>Added a sleep to wait out the race<\/span>/);
    expect(page).toContain("It waits instead of fixing the race.");
    expect(page).not.toContain("[intent-review");
    expect(page).toContain("Then: fixed for real on attempt 2.");
  });

  test("lists each fix to review with its command, as a checklist kept per run", () => {
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed", pr: { branchName: "nightshift/f-1", number: 7 } as never });
    const html = renderMorningReportHtml(input([fixed, base({ testId: "t/stuck.test.ts::s" })]));
    const start = html.indexOf('<ul class="queue"');
    const queue = html.slice(start, html.indexOf("</ul>", start));
    expect(queue).toContain('data-queue="r1"');
    expect(queue).toContain('<input type="checkbox" class="tick" data-review="gh pr checkout 7" aria-label="Mark f as reviewed">');
    expect(text(queue)).toContain("Still flaky: what was tried, and where to start.");
    expect(queue).toContain('<a href="#needs">');
    expect(html).toContain('<section class="sec" id="needs" data-reveal>');
    expect(text(html)).toContain("0 of 1 reviewed");
  });

  test("shows the agent relay and grouped fixes", () => {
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
    const front = html.slice(html.indexOf("<h1"), html.indexOf('<section class="sec"'));
    expect(text(front)).toContain("1 Fixed and proven 1 fix resolved 2 tests");
    expect(html).toContain('<section class="sec" id="night" data-reveal>');
    const relay = html.slice(html.indexOf('<ol class="relay"'));
    expect(relay).toContain("<li><b>Detective</b><span>1 lane</span></li>");
    expect(relay).toContain('<li><b>Fixer</b><span>1 lane</span><span class="back">sent back 1×</span></li>');
    expect(renderMorningReportHtml(input([fixed]))).not.toContain('class="relay"');
  });

  test("shows the night as a chart per agent, and every hand-off test by test, escaping test ids and artifacts", () => {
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
    expect(text(html)).toContain("7 hand-offs between the agents, 1 sent back for another try.");
    expect(html).toContain('<figure class="night" data-night');
    expect(html).toContain('<span class="pass" title="verified 20/20">Reporter</span>');
    expect(html).toContain('<i>↩</i><span class="warn" title="&lt;b&gt;rejected&lt;/b&gt;">Fixer</span>');
    expect(html).not.toContain("<script>bad()");
    expect(html).not.toContain("<b>rejected");
    expect(renderMorningReportHtml(input([fixed]))).toContain("No agent hand-offs were logged");
  });

  test("draws every test in the suite as a square: steady, fixed, or still flaky", () => {
    const ids = ["t/a.test.ts::steady", "t/b.test.ts::fixed", "t/c.test.ts::stuck"];
    const report = (testIds?: string[]) => {
      const run = input([base({ testId: ids[1], status: "fixed" }), base({ testId: ids[2] })]);
      return renderMorningReportHtml({ ...run, detection: { ...run.detection, testsSeen: 3, testIds } });
    };
    const html = report(ids);
    expect(text(html)).toContain("3 tests watched: 1 steady, 1 fixed, 1 still flaky.");
    expect(html).toContain('<i class="cell steady" title="steady: steady in every run"></i>');
    expect(html).toContain('<i class="cell fixed" title="fixed: fixed and proven"></i>');
    expect(html).toContain('<i class="cell needs" title="stuck: still flaky"></i>');
    expect(report(undefined)).not.toContain('class="tg"');
  });

  test("shows the cost of flakiness as a labelled estimate: saved after fixes, lost before any", () => {
    const fixed = base({ testId: "t/fixed.test.ts::f", status: "fixed" });
    const withImpact = (fixedIds: string[]) =>
      renderMorningReportHtml({
        ...input([fixed]),
        impact: estimateImpact({ flaky: [{ id: fixed.testId, failureRate: 0.5 }], suiteMs: 120_000, ciRunsPerMonth: 600, fixedIds }),
      });
    const saved = withImpact([fixed.testId]);
    expect(text(saved)).toContain("≈ 10.0 h CI time saved a month Estimate:");
    expect(saved).toContain("<b>≈ 300</b> fewer red CI builds a month");
    expect(saved).toContain("50% of CI runs go red from flakes, 0% after these fixes");
    expect(saved).toContain("Estimate: assumes tests fail independently");
    expect(text(withImpact([]))).toContain("CI time lost a month");
    expect(renderMorningReportHtml(input([fixed]))).not.toContain("red CI builds");
  });

  test("ships a script that parses, and animates only when the reader has not asked for less motion", () => {
    const html = renderMorningReportHtml(input([base({ testId: "t/fixed.test.ts::f", status: "fixed" })]));
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(2);
    for (const body of scripts) expect(() => new Function(body)).not.toThrow();
    // The head script picks the mode before the page paints, and every animated rule is scoped to it.
    expect(scripts[0]).toContain('matchMedia("(prefers-reduced-motion: reduce)").matches?"no-motion":"js"');
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    const animated = [...css.matchAll(/([^{}]+)\{[^{}]*\banimation:/g)].map((m) => m[1]!.trim());
    expect(animated.length).toBeGreaterThan(10);
    for (const selector of animated) expect(selector.split(",").every((part) => part.trim().startsWith(".js "))).toBe(true);
  });

  test("review command is a checkout or diff, never a merge", () => {
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "b", number: 3 } as never }))).toBe("gh pr checkout 3");
    expect(reviewCommand(base({ status: "fixed", pr: { branchName: "nightshift/x-1" } as never }))).toBe("git diff main...nightshift/x-1");
    expect(reviewCommand(base({ status: "unresolved" }))).toBeUndefined();
  });
});
