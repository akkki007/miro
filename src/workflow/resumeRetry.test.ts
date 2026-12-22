import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import type { RunTestsFn } from "../runner/batch.ts";
import { readHandoffs } from "../tools/handoff.ts";
import { providerReason, redactSecrets, resumeNightShift, startNightShift, type NightShiftEnv } from "./nightshift.ts";

const TEST_ID = "test/flaky/jobs.test.ts::background job completes";

test("transient diagnosis failure is retried on resume, and fixes can be handed to Tirion", async () => {
  const dir = tempDir("ns-retry-");
  const repoDir = join(dir, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "test/flaky"), { recursive: true });
  writeFileSync(join(repoDir, "src/jobs.ts"), "export class Job { done = false; }\n");
  writeFileSync(join(repoDir, "test/flaky/jobs.test.ts"), "// placeholder\n");

  const runTestsFn: RunTestsFn = async (opts) => {
    const fixed = readFileSync(join(opts.repoDir, "src/jobs.ts"), "utf8").includes("waiters");
    const status = fixed ? "passed" : opts.shuffleSeed % 2 === 1 ? "failed" : "passed";
    return {
      results: [
        { id: TEST_ID, file: "test/flaky/jobs.test.ts", name: "background job completes", status, durationMs: 1 },
      ],
      reportPath: join(opts.outputDir, "missing.json"),
      exitCode: status === "failed" ? 1 : 0,
    };
  };

  const brokenKey: ModelProvider = {
    id: "broken",
    supports: ["text"],
    async generate() {
      throw new Error("503 Service Unavailable");
    },
  };
  const goodDetective: ModelProvider = {
    id: "good",
    supports: ["text"],
    async generate() {
      return {
        content: JSON.stringify({
          testId: TEST_ID,
          category: "polling-timeout",
          rootCause: "polling races the timeout",
          evidence: "timed out",
          suggestedFix: "use promise waiters",
          filesToEdit: ["src/jobs.ts"],
        }),
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      };
    },
  };

  const base: NightShiftEnv = {
    stateDir: join(dir, "state"),
    logDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    runTestsFn,
    skipApprovalPause: true,
    sonar: { token: "", requireSonar: false },
  };
  const config = {
    repoDir,
    runner: "vitest" as const,
    reruns: 10,
    batchSize: 5,
    verifyRuns: 10,
    maxFixAttempts: 1,
    budgetUsd: 5,
    testTimeoutMs: 5_000,
  };

  const first = await startNightShift(config, { ...base, detectiveProvider: brokenKey, fixerBackend: "tirion" }, "retry");
  expect(first.unresolved).toBe(1);
  expect(first.fixed).toBe(0);

  const tirionCalls: string[][] = [];
  const second = await resumeNightShift("retry", {
    ...base,
    detectiveProvider: goodDetective,
    fixerBackend: "tirion",
    tirionExecFn: async (bin, args, cwd) => {
      tirionCalls.push([bin, ...args]);
      writeFileSync(join(cwd, "src/jobs.ts"), "export class Job { done = false; waiters: (() => void)[] = []; }\n");
      return "Replaced polling with promise waiters.";
    },
    getDiffFn: () =>
      "diff --git a/src/jobs.ts b/src/jobs.ts\n--- a/src/jobs.ts\n+++ b/src/jobs.ts\n@@ -1 +1 @@\n-export class Job { done = false; }\n+export class Job { done = false; waiters: (() => void)[] = []; }\n",
  });

  expect(tirionCalls).toHaveLength(1);
  expect(tirionCalls[0]).toEqual(expect.arrayContaining(["--prompt", "--access", "workspace", "fail-on-ask"]));
  expect(second.fixed).toBe(1);
  expect(second.unresolved).toBe(0);

  // The resume re-queued the test without logging its Runner/Triage hand-offs a second time.
  const handoffs = readHandoffs(second.logPath).map((h) => `${h.from}>${h.to}`);
  expect(handoffs).toEqual([
    "runner>triage",
    "triage>detective",
    "detective>reporter",
    "detective>fixer",
    "fixer>gatekeeper",
    "gatekeeper>verifier",
    "verifier>reporter",
  ]);
});

test("an invalid API key fails the run loudly (and resume can continue) instead of reporting 'unresolved'", async () => {
  const dir = tempDir("ns-auth-");
  const repoDir = join(dir, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/jobs.ts"), "export class Job {}\n");
  const runTestsFn: RunTestsFn = async (opts) => {
    const status = opts.shuffleSeed % 2 === 1 ? "failed" : "passed";
    return { results: [{ id: TEST_ID, file: "test/flaky/jobs.test.ts", name: "x", status, durationMs: 1 }], reportPath: join(opts.outputDir, "m.json"), exitCode: status === "failed" ? 1 : 0 };
  };
  const rejecting: ModelProvider = { id: "bad", supports: ["text"], async generate() { throw new Error("401 Incorrect API key provided: sk-xxxx"); } };
  const result = await startNightShift(
    { repoDir, runner: "vitest", reruns: 10, batchSize: 5, verifyRuns: 10, maxFixAttempts: 1, budgetUsd: 5, testTimeoutMs: 5_000 },
    { stateDir: join(dir, "state"), logDir: join(dir, "runs"), reportsDir: join(dir, "reports"), runTestsFn, skipApprovalPause: true, detectiveProvider: rejecting, fixerProvider: rejecting },
    "auth",
  );
  expect(result.status).toBe("failed");
  expect(result.error).toContain("rejected the API key");
  // The provider's own reason is kept, with the key masked.
  expect(result.error).toContain("Provider said: 401 Incorrect API key provided: sk-…");
  const log = readFileSync(result.logPath, "utf8");
  expect(log).toContain('"type":"model.auth_rejected"');
  expect(log + result.error).not.toContain("sk-xxxx");
});

test("credentials are masked before a provider error reaches a log", () => {
  expect(redactSecrets("key sk-proj-AbC_123-xyz and Bearer abc.def rejected")).toBe("key sk-… and Bearer … rejected");
  expect(providerReason(new Error("401\n  {\n \"message\": \"bad key rk-live_9999\" }"))).toBe('401 { "message": "bad key rk-…" }');
  expect(providerReason("plain")).toBe("plain");
});
