import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { renderMorningReport, writeMorningReport, type MorningReportInput } from "./morningReport.ts";
import { openIdempotentPr, type PrEvidence } from "./pr.ts";

const sampleEvidence = (branchName = "nightshift/jobs-test-2"): PrEvidence => ({
  runId: "run-rep1",
  testId: "test/flaky/jobs.test.ts::background job completes",
  branchName,
  failureRateBefore: 0.28,
  failuresBefore: 14,
  runsBefore: 50,
  failingSeeds: [101, 202],
  diagnosis: {
    testId: "test/flaky/jobs.test.ts::background job completes",
    category: "polling-timeout",
    rootCause: "waitUntilDone polls every 30ms against a 45ms test timeout.",
    evidence: "TestTimeoutError at 45ms in jobs.test.ts",
    suggestedFix: "Resolve a Promise when Job finishes instead of polling.",
    filesToEdit: ["src/jobs.ts"],
  },
  verification: {
    verifyId: "v-jobs-2",
    runId: "run-rep1",
    targetTestId: "test/flaky/jobs.test.ts::background job completes",
    repoDir: "demo-repo",
    passed: true,
    totalRuns: 200,
    expectedRuns: 200,
    targetPasses: 200,
    targetFailures: 0,
    regressions: [],
    failingSeedsTested: [101, 202],
    failedSeeds: [],
    seeds: [101, 202],
    reason: "Passed 200/200 shuffled reruns.",
    finishedAt: "2026-12-20T06:00:00.000Z",
  },
  gate: {
    passed: true,
    testId: "test/flaky/jobs.test.ts::background job completes",
    attempt: 2,
    changedLines: 14,
    filesChanged: ["src/jobs.ts"],
    violations: [],
    sonar: {
      passed: true,
      status: "OK",
      projectKey: "akkki007_miro",
      conditions: [],
      reason: "SonarQube quality gate passed (OK).",
    },
    reasons: [],
  },
  fixSummary: "Replaced 30ms polling loop with event-driven promise resolution.",
});

describe("openIdempotentPr", () => {
  test("never creates duplicate PRs across reruns or resumes", () => {
    const dir = tempDir("ns-pr-");
    const registryPath = join(dir, "prs.json");
    const log = createLogger(join(dir, "run.jsonl"));
    const ghCalls: string[][] = [];

    const ghFn = (args: string[]) => {
      ghCalls.push(args);
      if (args[1] === "list") return "[]";
      return "https://github.com/akkki007/miro/pull/42";
    };

    const first = openIdempotentPr({
      evidence: sampleEvidence(),
      repoDir: dir,
      registryPath,
      dryRun: false,
      ghFn,
      log,
    });
    expect(first.created).toBe(true);
    expect(first.number).toBe(42);
    expect(first.body).toContain("200/200 passed");
    expect(first.body).toContain("Awaiting human approval");

    // Second call (resume) hits local registry — zero extra gh calls
    const second = openIdempotentPr({
      evidence: sampleEvidence(),
      repoDir: dir,
      registryPath,
      dryRun: false,
      ghFn,
      log,
    });
    expect(second.created).toBe(false);
    expect(second.url).toBe("https://github.com/akkki007/miro/pull/42");
    expect(ghCalls).toHaveLength(2); // list + create only once
  });
});

describe("Morning Report", () => {
  test("renders fixed, gatekeeper-blocked cheat attempts, and unresolved tests", () => {
    const dir = tempDir("ns-report-");
    const ev = sampleEvidence();
    const input: MorningReportInput = {
      runId: "run-rep1",
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: "2026-12-20T06:15:00.000Z",
      detection: {
        runId: "run-rep1",
        repoDir: "demo-repo",
        totalRuns: 300,
        batches: 30,
        testsSeen: 30,
        flaky: [
          { id: ev.testId, runs: 300, failures: 84, failureRate: 0.28, flaky: true },
          { id: "test/flaky/other.test.ts::unfixed", runs: 300, failures: 30, failureRate: 0.1, flaky: true },
        ],
        alwaysFailing: [],
        failingSeeds: { [ev.testId]: [101, 202] },
        finishedAt: "2026-12-20T01:00:00.000Z",
      },
      outcomes: [
        {
          testId: ev.testId,
          failureRateBefore: 0.28,
          failuresBefore: 84,
          runsBefore: 300,
          failingSeeds: [101, 202],
          status: "fixed",
          diagnosis: ev.diagnosis,
          attempts: [
            {
              attempt: 1,
              branchName: "nightshift/jobs-test-1",
              status: "rejected_by_gate",
              gate: {
                ...ev.gate,
                passed: false,
                attempt: 1,
                violations: [{ rule: "no-raised-timeout", file: "test/flaky/jobs.test.ts", message: "raised timeout" }],
                reasons: ["[no-raised-timeout] raised timeout"],
              },
            },
            {
              attempt: 2,
              branchName: "nightshift/jobs-test-2",
              status: "passed",
              gate: ev.gate,
              verification: ev.verification,
            },
          ],
          pr: {
            testId: ev.testId,
            branchName: "nightshift/jobs-test-2",
            title: "fix(flaky): background job completes",
            body: "...",
            url: "https://github.com/akkki007/miro/pull/42",
            number: 42,
            created: true,
            dryRun: false,
            createdAt: "2026-12-20T06:00:00.000Z",
          },
          finalReason: "Verified 200/200 and passed Gatekeeper.",
        },
        {
          testId: "test/flaky/other.test.ts::unfixed",
          failureRateBefore: 0.1,
          failuresBefore: 30,
          runsBefore: 300,
          failingSeeds: [555],
          status: "unresolved",
          attempts: [],
          finalReason: "Budget limit reached before fix attempt.",
        },
      ],
      budget: { budgetUsd: 5, spentUsd: 1.25, inputTokens: 100_000, outputTokens: 20_000, calls: 12 },
      resumesSurvived: 1,
    };

    const md = renderMorningReport(input);
    expect(md).toContain("6h 15m 0s");
    expect(md).toContain("0 PRs auto-merged");
    expect(md).toContain("no-raised-timeout");
    expect(md).toContain("200/200 pass");
    expect(md).toContain("Budget limit reached");

    const reportPath = join(dir, "reports", "run-rep1.md");
    const published = writeMorningReport({ input, reportPath });
    expect(readFileSync(published.reportPath, "utf8")).toBe(md);
  });
});
