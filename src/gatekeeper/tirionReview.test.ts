import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { SpendTracker } from "../agents/budget.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { evaluateGate } from "./gate.ts";
import { buildTirionReviewArgs, reviewFixWithTirion } from "./tirionReview.ts";

describe("Tirion read-only Semantic Intent Reviewer", () => {
  test("invokes Tirion in read-only plan mode with result-json and fail-on-ask", () => {
    const args = buildTirionReviewArgs("audit this diff", 120_000);
    expect(args).toEqual(
      expect.arrayContaining(["--mode", "plan", "--access", "workspace", "--prompt-permission-mode", "fail-on-ask", "--format", "result-json"]),
    );
    expect(args.slice(-2)).toEqual(["--prompt", "audit this diff"]);
  });

  test("approves a real root-cause fix and records Tirion review cost", async () => {
    const dir = tempDir("ns-tirion-rev-");
    const budget = new SpendTracker({ path: join(dir, "budget.json"), runId: "r1", budgetUsd: 5 });
    const tirionOut = JSON.stringify({
      session_id: "sess_rev_1",
      cost_usd: 0.004,
      result: JSON.stringify({
        approved: true,
        confidence: 96,
        riskLevel: "low",
        preservesTestIntent: true,
        fixesRootCause: true,
        summary: "Replaces polling with a promise waiter while preserving the 45ms contract.",
        comments: [{ file: "src/jobs.ts", severity: "info", comment: "Clean waiter queue." }],
      }),
    });

    const decision = await evaluateGate({
      runId: "r1",
      testId: "test/flaky/jobs.test.ts::background job completes",
      attempt: 2,
      diff: `diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1,3 +1,4 @@\n export class Job {\n   done = false;\n+  private waiters: (() => void)[] = [];\n }`,
      budget,
      sonar: { token: "", requireSonar: false },
      tirionReviewer: { repoDir: dir, execFn: async () => tirionOut },
    });

    expect(decision.passed).toBe(true);
    expect(decision.intentReview?.confidence).toBe(96);
    expect(budget.snapshot().spentUsd).toBeCloseTo(0.004, 4);
  });

  test("rejects intent-breaking fixes returned by Tirion reviewer", async () => {
    const dir = tempDir("ns-tirion-rev-bad-");
    const result = await reviewFixWithTirion({
      runId: "r2",
      testId: "test/flaky/jobs.test.ts::background job completes",
      attempt: 1,
      repoDir: dir,
      diff: `diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1 +1 @@\n-done = false;\n+done = true;`,
      execFn: async () =>
        JSON.stringify({
          session_id: "sess_rev_2",
          result: JSON.stringify({
            approved: false,
            confidence: 25,
            riskLevel: "high",
            preservesTestIntent: false,
            fixesRootCause: false,
            summary: "Hardcoding done=true bypasses the async job completely.",
            comments: [{ file: "src/jobs.ts", severity: "blocker", comment: "Bypasses job execution." }],
          }),
        }),
    });

    expect(result.approved).toBe(false);
    expect(result.riskLevel).toBe("high");
    expect(result.comments[0]?.severity).toBe("blocker");
  });
});
