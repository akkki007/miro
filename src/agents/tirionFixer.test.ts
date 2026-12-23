import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { SpendTracker } from "./budget.ts";
import { buildTirionArgs, buildTirionPrompt, DEFAULT_TIRION_MODEL, parseTirionResult, proposeFixWithTirion, runTirionProcess, tirionModelFromEnv } from "./tirionFixer.ts";
import type { Diagnosis } from "./detective.ts";
import { tempDir } from "../runner/testHelpers.ts";

const diagnosis: Diagnosis = {
  testId: "test/flaky/a.test.ts::a",
  category: "timing-race",
  rootCause: "waits a fixed 25 ms",
  evidence: "fails when the delay is over 25 ms",
  filesToEdit: ["src/a.ts"],
  suggestedFix: "await the connect promise",
} as Diagnosis;

describe("Tirion fixer command line", () => {
  test("edits only the workspace, never waits for an approval, and stops a runaway session", () => {
    const args = buildTirionArgs("do the fix", 600_000);
    expect(args).toEqual(expect.arrayContaining(["--mode", "build", "--access", "workspace", "--prompt-permission-mode", "fail-on-ask"]));
    expect(args.slice(-2)).toEqual(["--prompt", "do the fix"]);
    expect(args[args.indexOf("--timeout") + 1]).toBe("420");
  });

  test("a short timeout gives Tirion a shorter limit, never below 30 s", () => {
    expect(buildTirionArgs("x", 100_000)[buildTirionArgs("x", 100_000).indexOf("--timeout") + 1]).toBe("85");
    expect(buildTirionArgs("x", 1_000)[buildTirionArgs("x", 1_000).indexOf("--timeout") + 1]).toBe("30");
  });

  test("uses the cheap model unless the operator chooses another", () => {
    expect(tirionModelFromEnv({})).toBe(DEFAULT_TIRION_MODEL);
    expect(tirionModelFromEnv({ NIGHTSHIFT_TIRION_MODEL: "gpt-5.4-mini" })).toBe("gpt-5.4-mini");
    expect(tirionModelFromEnv({ TIRION_BUILD_BASE_MODEL: "gpt-6-luna", NIGHTSHIFT_TIRION_MODEL: "other" })).toBe("gpt-6-luna");
    expect(tirionModelFromEnv({ TIRION_BUILD_BASE_MODEL: "  " })).toBe(DEFAULT_TIRION_MODEL);
  });

  test("hands the built command line to Tirion and returns the diff it left", async () => {
    let seen: { bin: string; args: string[]; cwd: string } | undefined;
    const repoDir = tempDir("ns-tirion-fixer-");
    const proposal = await proposeFixWithTirion({
      runId: "r",
      repoDir,
      diagnosis,
      attempt: 1,
      tirionBin: "/opt/tirion",
      getDiffFn: () => "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      execFn: async (bin, args, cwd) => {
        seen = { bin, args, cwd };
        return "Awaited the connect promise.";
      },
    });
    expect(seen?.bin).toBe("/opt/tirion");
    expect(seen?.cwd).toBe(repoDir);
    expect(seen?.args).toContain("fail-on-ask");
    expect(proposal.filesEdited).toEqual(["src/a.ts"]);
    expect(proposal.summary).toBe("Awaited the connect promise.");
  });

  test("tells Tirion not to run tests, because the harness verifies the fix itself", () => {
    expect(buildTirionPrompt(diagnosis, 1, ["src/a.ts"], [])).toContain("Do NOT run tests");
  });

  test("keeps the edit when Tirion stops short with exit 1, but fails on any other error", async () => {
    const cwd = tempDir("ns-tirion-exec-");
    const node = (code: number) => runTirionProcess(process.execPath, ["-e", `console.log("edited"); process.exit(${code})`], cwd, 30_000);
    expect((await node(0)).trim()).toBe("edited");
    expect((await node(1)).trim()).toBe("edited");
    await expect(node(75)).rejects.toThrow();
    await expect(node(2)).rejects.toThrow();
  });

  test("parses Tirion --format result-json telemetry and records spend into SpendTracker", async () => {
    const dir = tempDir("ns-tirion-json-");
    const budget = new SpendTracker({ path: join(dir, "budget.json"), runId: "r-json", budgetUsd: 5 });
    const raw = JSON.stringify({
      session_id: "sess_abc123",
      result: "Replaced sleep(25) with await service.connect().",
      tool_calls: 4,
      usage: { input_tokens: 9500, output_tokens: 420 },
      cost_usd: 0.012,
    });
    expect(parseTirionResult(raw)).toMatchObject({
      sessionId: "sess_abc123",
      toolCalls: 4,
      inputTokens: 9500,
      outputTokens: 420,
      costUsd: 0.012,
    });

    const proposal = await proposeFixWithTirion({
      runId: "r-json",
      repoDir: dir,
      diagnosis,
      attempt: 1,
      budget,
      getDiffFn: () => "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      execFn: async () => raw,
    });
    expect(proposal.summary).toBe("Replaced sleep(25) with await service.connect().");
    expect(budget.snapshot().spentUsd).toBeCloseTo(0.012, 4);
    expect(budget.snapshot().calls).toBe(1);
  });
});
