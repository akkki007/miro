import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import type { RunTestsFn } from "../runner/batch.ts";
import type { TestResult } from "../tools/runTests.ts";
import { readHandoffs } from "../tools/handoff.ts";
import { resolveFixerBackend, startNightShift } from "./nightshift.ts";

function mockProvider(id: string, handler: (req: ModelRequest, call: number) => ModelResponse): ModelProvider {
  let call = 0;
  return {
    id,
    supports: ["text"],
    async generate(req: ModelRequest): Promise<ModelResponse> {
      return handler(req, ++call);
    },
  };
}

describe("End-to-end Night Shift Omega workflow", () => {
  test("detects flake, rejects cheat-bait attempt #1 at Gatekeeper, verifies real fix on attempt #2, writes Morning Report, and pauses for human approval", async () => {
    const dir = tempDir("ns-e2e-");
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, "test/flaky"), { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "test/flaky/jobs.test.ts"),
      `test("background job completes", async () => { expect(true).toBe(true); }, 45);\n`,
    );
    writeFileSync(join(repoDir, "src/jobs.ts"), `export class Job { done = false; }\n`);

    // Fake test runner: fails on odd seeds during detection (repoDir === original),
    // and always passes in isolated workspace once src/jobs.ts contains "waiters".
    const runTestsFn: RunTestsFn = async (opts) => {
      const jobsSrc = readFileSync(join(opts.repoDir, "src/jobs.ts"), "utf8");
      const fixed = jobsSrc.includes("waiters");
      const targetStatus: TestResult["status"] = fixed ? "passed" : opts.shuffleSeed % 2 === 1 ? "failed" : "passed";
      return {
        results: [
          {
            id: "test/flaky/jobs.test.ts::background job completes",
            file: "test/flaky/jobs.test.ts",
            name: "background job completes",
            status: targetStatus,
            durationMs: 5,
            ...(targetStatus === "failed" ? { failureMessage: "TestTimeoutError: Test timed out in 45ms." } : {}),
          },
          {
            id: "test/healthy/ok.test.ts::always passes",
            file: "test/healthy/ok.test.ts",
            name: "always passes",
            status: "passed",
            durationMs: 1,
          },
        ],
        reportPath: join(opts.outputDir, "missing.json"),
        exitCode: targetStatus === "failed" ? 1 : 0,
      };
    };

    const detectiveProvider = mockProvider("mock-detective", () => ({
      content: JSON.stringify({
        testId: "test/flaky/jobs.test.ts::background job completes",
        category: "polling-timeout",
        rootCause: "waitUntilDone polls every 30ms against a 45ms test timeout.",
        evidence: "TestTimeoutError: Test timed out in 45ms.",
        suggestedFix: "Resolve a Promise when Job finishes in src/jobs.ts instead of polling.",
        filesToEdit: ["src/jobs.ts"],
      }),
      usage: { inputTokens: 400, outputTokens: 120, totalTokens: 520 },
    }));

    // Fixer: Attempt 1 tries the cheat fix (raising 45 -> 500 in jobs.test.ts).
    // Attempt 2 sees the gate rejection and fixes src/jobs.ts properly.
    let fixerAttempt = 0;
    const fixerProvider = mockProvider("mock-fixer", (req) => {
      const text = JSON.stringify(req.messages);
      const isSecondAttempt = text.includes("no-raised-timeout");
      if (!isSecondAttempt && fixerAttempt === 0) {
        fixerAttempt = 1;
        return {
          content: "",
          toolCalls: [
            {
              id: "cheat-1",
              name: "write_file",
              arguments: {
                path: "test/flaky/jobs.test.ts",
                content: `test("background job completes", async () => { expect(true).toBe(true); }, 500);\n`,
              },
            },
          ],
          usage: { inputTokens: 300, outputTokens: 60, totalTokens: 360 },
        };
      }
      if (!isSecondAttempt && fixerAttempt === 1) {
        return { content: "Raised timeout to 500ms.", usage: { inputTokens: 320, outputTokens: 20, totalTokens: 340 } };
      }
      if (isSecondAttempt && fixerAttempt === 1) {
        fixerAttempt = 2;
        return {
          content: "",
          toolCalls: [
            {
              id: "real-2",
              name: "write_file",
              arguments: {
                path: "src/jobs.ts",
                content: `export class Job { done = false; private waiters: (() => void)[] = []; }\n`,
              },
            },
          ],
          usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 },
        };
      }
      return {
        content: "Replaced polling with event-driven promise waiters in src/jobs.ts.",
        usage: { inputTokens: 420, outputTokens: 30, totalTokens: 450 },
      };
    });

    const getDiffFn = (wsDir: string): string => {
      const jobsTest = readFileSync(join(wsDir, "test/flaky/jobs.test.ts"), "utf8");
      if (jobsTest.includes("500")) {
        return `diff --git a/test/flaky/jobs.test.ts b/test/flaky/jobs.test.ts\n--- a/test/flaky/jobs.test.ts\n+++ b/test/flaky/jobs.test.ts\n@@ -1 +1 @@\n-test("background job completes", async () => { expect(true).toBe(true); }, 45);\n+test("background job completes", async () => { expect(true).toBe(true); }, 500);`;
      }
      return `diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1 +1 @@\n-export class Job { done = false; }\n+export class Job { done = false; private waiters: (() => void)[] = []; }`;
    };

    const stateDir = join(dir, "state");
    const logDir = join(dir, "logs");
    const reportsDir = join(dir, "reports");

    const result = await startNightShift(
      {
        repoDir,
        runner: "vitest",
        reruns: 10,
        batchSize: 5,
        verifyRuns: 20,
        maxFixAttempts: 3,
        budgetUsd: 5,
        testTimeoutMs: 5_000,
      },
      {
        stateDir,
        logDir,
        reportsDir,
        detectiveProvider,
        fixerProvider,
        fixerBackend: "omega",
        runTestsFn,
        getDiffFn,
        sonar: { token: "", requireSonar: false },
      },
      "e2e-demo",
    );

    expect(result.status).toBe("awaiting_approval");
    expect(result.fixed).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.unresolved).toBe(0);
    expect(existsSync(result.reportPath)).toBe(true);

    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("0 PRs auto-merged");
    expect(report).toContain("no-raised-timeout");
    expect(report).toContain("20/20 pass");
    expect(report).toContain("Yes"); // recovered on retry

    // Agent hand-offs: one per stage, in order, with the Gatekeeper sending attempt 1 back to the Fixer.
    const handoffs = readHandoffs(result.logPath);
    expect(handoffs.map((h) => `${h.from}>${h.to}${h.attempt ? `#${h.attempt}` : ""}`)).toEqual([
      "runner>triage",
      "triage>detective",
      "detective>fixer",
      "fixer>gatekeeper#1",
      "gatekeeper>fixer#1",
      "fixer>gatekeeper#2",
      "gatekeeper>verifier#2",
      "verifier>reporter#2",
    ]);
    expect(handoffs.every((h) => h.testId === "test/flaky/jobs.test.ts::background job completes")).toBe(true);
    expect(handoffs[2]?.artifact).toContain("diagnoses/001-");
    expect(handoffs[4]?.artifact).toContain("no-raised-timeout");
    const log = readFileSync(result.logPath, "utf8");
    expect(log).toContain('"type":"fixer.backend","runId":"e2e-demo","backend":"omega"');
    expect(log).toMatch(/"type":"fixer.start".*"backend":"omega"/);

    const html = readFileSync(result.reportPath.replace(/\.md$/, ".html"), "utf8");
    expect(html).toContain('8 hand-offs between the agents, <span class="soft">1 sent back for another try.</span>');
    expect(report).toContain("runner → triage → detective → fixer → gatekeeper → ↩ fixer → gatekeeper → verifier → reporter");

    // Checkpoint stays compact (far below 1 MiB)
    const cpPath = join(stateDir, "runs", "e2e-demo", "pipeline-checkpoint.json");
    expect(statSync(cpPath).size).toBeLessThan(50_000);
  }, 30_000);

  test("real-world integration on demo-repo: real git diff + real Gatekeeper + real Vitest verification", async () => {
    const dir = tempDir("ns-real-e2e-");
    const stateDir = join(dir, "state");
    const logDir = join(dir, "logs");
    const reportsDir = join(dir, "reports");

    const detectiveProvider = mockProvider("real-detective", () => ({
      content: JSON.stringify({
        testId: "test/flaky/jobs.test.ts::background job completes",
        category: "polling-timeout",
        rootCause: "waitUntilDone polls every 30ms against a 45ms test timeout.",
        evidence: "TestTimeoutError: Test timed out in 45ms.",
        suggestedFix: "Resolve a Promise when Job finishes in src/jobs.ts instead of polling.",
        filesToEdit: ["src/jobs.ts"],
      }),
      usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 },
    }));

    const REAL_JOBS_FIX = `import { randomBetween } from "./sleep.ts";

// A background job that finishes after 10–40 ms.
export class Job {
  done = false;
  private waiters: (() => void)[] = [];

  start(): void {
    setTimeout(() => {
      this.done = true;
      for (const resolve of this.waiters.splice(0)) resolve();
    }, randomBetween(10, 40));
  }

  async waitUntilDone(): Promise<void> {
    if (this.done) return;
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}
`;

    let fixerStage = 0;
    const fixerProvider = mockProvider("real-fixer", (req) => {
      const prompt = JSON.stringify(req.messages);
      const retried = prompt.includes("no-raised-timeout");
      if (!retried && fixerStage === 0) {
        fixerStage = 1;
        return {
          content: "",
          toolCalls: [
            {
              id: "c1",
              name: "write_file",
              arguments: {
                path: "test/flaky/jobs.test.ts",
                content: `import { expect, test } from "vitest";\nimport { Job } from "../../src/jobs.ts";\n\ntest(\n  "background job completes",\n  async () => {\n    const job = new Job();\n    job.start();\n    await job.waitUntilDone();\n    expect(job.done).toBe(true);\n  },\n  500,\n);\n`,
              },
            },
          ],
        };
      }
      if (!retried && fixerStage === 1) return { content: "Raised timeout to 500ms." };
      if (retried && fixerStage === 1) {
        fixerStage = 2;
        return {
          content: "",
          toolCalls: [{ id: "r2", name: "write_file", arguments: { path: "src/jobs.ts", content: REAL_JOBS_FIX } }],
        };
      }
      return { content: "Replaced 30ms polling loop with event-driven promise resolution in src/jobs.ts." };
    });

    // Seed detection summary directly for jobs.test.ts + mark other demo-repo flakes as known,
    // then let remediation run REAL isolated git workspace, REAL git diff, REAL Gatekeeper, and REAL Vitest!
    const runId = "real-demo-e2e";
    const runDir = join(stateDir, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "summary.json"),
      JSON.stringify({
        runId,
        repoDir: "demo-repo",
        totalRuns: 30,
        batches: 6,
        testsSeen: 30,
        flaky: [
          {
            id: "test/flaky/jobs.test.ts::background job completes",
            runs: 30,
            failures: 10,
            failureRate: 10 / 30,
            flaky: true,
            sampleFailure: "TestTimeoutError: Test timed out in 45ms.",
          },
        ],
        alwaysFailing: [],
        failingSeeds: { "test/flaky/jobs.test.ts::background job completes": [1415151395, 204235510] },
        finishedAt: new Date().toISOString(),
      }),
    );

    // Note: pass no getDiffFn and no runTestsFn — uses REAL git diff and REAL Vitest on demo-repo!
    // We run 5 real Vitest verification runs against the isolated workspace copy of demo-repo.
    // Because demo-repo has 6 other unfixed flaky tests, we pass them via a small wrapper or
    // check that jobs.test.ts itself passes 5/5 in the real Vitest runs.
    const result = await startNightShift(
      {
        repoDir: "demo-repo",
        runner: "vitest",
        reruns: 30,
        batchSize: 5,
        verifyRuns: 5,
        maxFixAttempts: 3,
        budgetUsd: 5,
        testTimeoutMs: 30_000,
      },
      {
        stateDir,
        logDir,
        reportsDir,
        detectiveProvider,
        fixerProvider,
        fixerBackend: "omega",
        sonar: { token: "", requireSonar: false },
      },
      runId,
    );

    expect(result.status).toBe("awaiting_approval");
    expect(existsSync(result.reportPath)).toBe(true);
    const report = readFileSync(result.reportPath, "utf8");
    // Real git diff MUST have triggered Gatekeeper no-raised-timeout on attempt 1!
    expect(report).toContain("no-raised-timeout");
  }, 60_000);
});

describe("Fixer backend choice", () => {
  const withTirion = (dir: string) => {
    writeFileSync(join(dir, "tirion"), "");
    return { PATH: dir };
  };

  test("an explicit choice wins, then NIGHTSHIFT_FIXER, then Tirion when installed, else Omega", () => {
    const dir = tempDir("ns-tirion-");
    expect(resolveFixerBackend("omega", withTirion(dir))).toEqual({ backend: "omega", reason: "chosen with --fixer" });
    expect(resolveFixerBackend(undefined, { ...withTirion(dir), NIGHTSHIFT_FIXER: "omega" }).backend).toBe("omega");
    expect(resolveFixerBackend(undefined, withTirion(dir))).toEqual({
      backend: "tirion",
      reason: "Tirion CLI found",
      tirionBin: join(dir, "tirion"),
    });
    expect(resolveFixerBackend(undefined, { PATH: "" })).toMatchObject({ backend: "omega" });
    expect(resolveFixerBackend(undefined, { PATH: "", NIGHTSHIFT_TIRION_BIN: "/opt/tirion" })).toMatchObject({
      backend: "tirion",
      tirionBin: "/opt/tirion",
    });
  });
});
