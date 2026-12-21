import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { BudgetExceededError, DEFAULT_PRICES, SpendTracker, pricesFromEnv } from "./budget.ts";
import { diagnoseFlakyTest, validateDiagnosis } from "./detective.ts";
import { branchNameFor, proposeFix } from "./fixer.ts";
import { createReadOnlyRepoTools, createScopedWriteTool, safeRepoPath } from "./repoTools.ts";

function scriptedProvider(id: string, responses: ((req: ModelRequest) => ModelResponse)[]): ModelProvider {
  let call = 0;
  return {
    id,
    supports: ["text"],
    async generate(req: ModelRequest): Promise<ModelResponse> {
      const fn = responses[Math.min(call++, responses.length - 1)];
      return fn(req);
    },
  };
}

describe("SpendTracker", () => {
  test("persists spend across reloads and throws when budget is exhausted", () => {
    const dir = tempDir("ns-budget-");
    const path = join(dir, "budget.json");
    const log = createLogger(join(dir, "run.jsonl"));

    const tracker = new SpendTracker({ path, runId: "r1", budgetUsd: 1.0, log });
    tracker.assertWithinBudget();
    tracker.record({ label: "call-1", inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.6 });
    expect(tracker.remainingUsd()).toBeCloseTo(0.4, 5);

    // Reload from disk (simulating crash-resume)
    const reloaded = new SpendTracker({ path, runId: "r1", budgetUsd: 1.0, log });
    expect(reloaded.snapshot().spentUsd).toBeCloseTo(0.6, 5);
    reloaded.record({ label: "call-2", costUsd: 0.5 });
    expect(() => reloaded.assertWithinBudget()).toThrow(BudgetExceededError);
  });
});

describe("token prices for the spend cap", () => {
  test("come from the environment, both or neither, and price calls the provider does not cost", () => {
    expect(pricesFromEnv({})).toBe(DEFAULT_PRICES);
    const prices = pricesFromEnv({ NIGHTSHIFT_PRICE_INPUT_PER_M: " 2 ", NIGHTSHIFT_PRICE_OUTPUT_PER_M: "8" });
    expect(prices).toMatchObject({ inputPerM: 2, outputPerM: 8 });
    expect(() => pricesFromEnv({ NIGHTSHIFT_PRICE_INPUT_PER_M: "2" })).toThrow("NIGHTSHIFT_PRICE_OUTPUT_PER_M");
    expect(() => pricesFromEnv({ NIGHTSHIFT_PRICE_INPUT_PER_M: "-1", NIGHTSHIFT_PRICE_OUTPUT_PER_M: "8" })).toThrow("USD per million tokens");

    const dir = tempDir("ns-prices-");
    const tracker = new SpendTracker({ path: join(dir, "b.json"), runId: "r1", budgetUsd: 1, prices });
    // 100k input at $2/M + 50k output at $8/M = $0.20 + $0.40.
    expect(tracker.record({ inputTokens: 100_000, outputTokens: 50_000, label: "x" }).spentUsd).toBeCloseTo(0.6);
    expect(tracker.record({ costUsd: 0.5, label: "reported" }).spentUsd).toBeCloseTo(1.1);
    expect(() => tracker.assertWithinBudget()).toThrow(BudgetExceededError);
    const nano = new SpendTracker({ path: join(dir, "n.json"), runId: "r2", budgetUsd: 1 });
    expect(nano.record({ inputTokens: 1_000_000, outputTokens: 1_000_000, label: "x" }).spentUsd).toBeCloseTo(0.45);
  });
});

describe("repoTools security & scoping", () => {
  // Model providers reject the whole request over one bad tool schema (a real run failed on "string?").
  test("every model-facing tool has a plain JSON Schema with real types", async () => {
    const dir = tempDir("ns-schema-");
    const tools = [...createReadOnlyRepoTools(dir), createScopedWriteTool(dir, ["test/a.test.ts"])];
    const types = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
    for (const t of tools) {
      const schema = t.inputSchema as { type: string; properties: Record<string, { type: string | string[] }>; required?: string[]; additionalProperties?: boolean };
      expect(schema.type, t.name).toBe("object");
      expect(schema.additionalProperties, t.name).toBe(false);
      for (const [key, prop] of Object.entries(schema.properties)) {
        for (const ty of [prop.type].flat()) expect(types.has(ty), `${t.name}.${key}: ${ty}`).toBe(true);
        expect(schema.required, `${t.name}.${key} must be required (use a null type for optional)`).toContain(key);
      }
    }
    const list = tools.find((t) => t.name === "list_files")!;
    expect(await list.execute({ subdir: null } as never, {} as never)).toMatchObject({ error: null });
  });

  test("blocks path traversal and forbidden dependency edits", () => {
    const dir = tempDir("ns-repo-");
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "test/a.test.ts"), "test('a', () => {});\n");
    writeFileSync(join(dir, "package.json"), '{"name":"x"}\n');

    expect(() => safeRepoPath(dir, "../docs/demo-answer-key.md")).toThrow(/escapes/);
    expect(() => safeRepoPath(dir, "/etc/passwd")).toThrow(/Invalid relative/);

    const readTools = createReadOnlyRepoTools(dir);
    expect(readTools.map((t) => t.name).sort()).toEqual(["list_files", "read_file"]);

    const writeTool = createScopedWriteTool(dir, ["test/a.test.ts"]);
    expect(() =>
      writeTool.execute({ path: "package.json", content: "{}" }, {} as never),
    ).toThrow(/forbidden/);
    expect(() =>
      writeTool.execute({ path: "test/other.test.ts", content: "x" }, {} as never),
    ).toThrow(/not in allowedFiles/);
  });
});

describe("Detective agent", () => {
  test("reads test file via tool, retries invalid JSON, and returns validated diagnosis", async () => {
    const dir = tempDir("ns-detective-");
    mkdirSync(join(dir, "repo/test/flaky"), { recursive: true });
    writeFileSync(
      join(dir, "repo/test/flaky/users.test.ts"),
      `test("saved user can be read back", async () => { saveUser("u1", "Asha"); await sleep(10); });\n`,
    );

    const log = createLogger(join(dir, "run.jsonl"));
    const budget = new SpendTracker({ path: join(dir, "budget.json"), runId: "r-det", budgetUsd: 5, log });

    const provider = scriptedProvider("mock-detective", [
      // First attempt: returns malformed non-JSON text
      () => ({
        content: "I think it is missing await.",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      }),
      // Second attempt: calls read_file tool first
      () => ({
        content: "",
        toolCalls: [{ id: "tc1", name: "read_file", arguments: { path: "test/flaky/users.test.ts" } }],
        usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
      }),
      // Then returns valid structured JSON diagnosis
      () => ({
        content: JSON.stringify({
          testId: "test/flaky/users.test.ts::saved user can be read back",
          category: "missing-await",
          rootCause: "saveUser is async and called without await before reading userStore.",
          evidence: "users.test.ts calls saveUser without await and sleeps 10ms.",
          suggestedFix: "Await saveUser('u1', 'Asha') directly and remove sleep(10).",
          filesToEdit: ["test/flaky/users.test.ts"],
        }),
        usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280 },
      }),
    ]);

    const diagnosis = await diagnoseFlakyTest({
      runId: "r-det",
      repoDir: join(dir, "repo"),
      flakyTest: {
        id: "test/flaky/users.test.ts::saved user can be read back",
        runs: 50,
        failures: 5,
        failureRate: 0.1,
        flaky: true,
        sampleFailure: "expected undefined to be 'Asha'",
      },
      failingSeeds: [101, 202],
      provider,
      budget,
      log,
      maxParseAttempts: 2,
    });

    expect(diagnosis.category).toBe("missing-await");
    expect(diagnosis.filesToEdit).toEqual(["test/flaky/users.test.ts"]);
    expect(budget.snapshot().calls).toBe(2);
  });

  test("validateDiagnosis rejects unknown categories and traversal paths", () => {
    const dir = tempDir("ns-val-");
    expect(() =>
      validateDiagnosis(
        {
          category: "made-up",
          rootCause: "x",
          evidence: "y",
          suggestedFix: "z",
          filesToEdit: ["../secret.md"],
        },
        "t1",
        dir,
      ),
    ).toThrow(/Invalid diagnosis/);
  });
});

describe("Fixer agent", () => {
  test("edits allowed file via write_file, passes previous rejection reasons, and returns diff", async () => {
    const dir = tempDir("ns-fixer-");
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, "test/flaky"), { recursive: true });
    const filePath = join(repoDir, "test/flaky/users.test.ts");
    writeFileSync(filePath, 'test("u", async () => { saveUser(); await sleep(10); });\n');

    const log = createLogger(join(dir, "run.jsonl"));
    const budget = new SpendTracker({ path: join(dir, "budget.json"), runId: "r-fix", budgetUsd: 5, log });

    let sawRejectionInPrompt = false;
    const provider = scriptedProvider("mock-fixer", [
      (req) => {
        const promptText = JSON.stringify(req.messages);
        sawRejectionInPrompt = promptText.includes("no-added-sleep");
        return {
          content: "",
          toolCalls: [
            {
              id: "w1",
              name: "write_file",
              arguments: {
                path: "test/flaky/users.test.ts",
                content: 'test("u", async () => { await saveUser(); });\n',
              },
            },
          ],
          usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        };
      },
      () => ({
        content: "Awaited saveUser() and removed sleep(10).",
        usage: { inputTokens: 250, outputTokens: 20, totalTokens: 270 },
      }),
    ]);

    const proposal = await proposeFix({
      runId: "r-fix",
      repoDir,
      diagnosis: {
        testId: "test/flaky/users.test.ts::saved user can be read back",
        category: "missing-await",
        rootCause: "Missing await on saveUser",
        evidence: "users.test.ts:6",
        suggestedFix: "Add await before saveUser and remove sleep",
        filesToEdit: ["test/flaky/users.test.ts"],
      },
      attempt: 2,
      previousRejectionReasons: ["[no-added-sleep] Adding sleep in a test is forbidden."],
      provider,
      budget,
      log,
      getDiffFn: () =>
        `diff --git a/test/flaky/users.test.ts b/test/flaky/users.test.ts\n--- a/test/flaky/users.test.ts\n+++ b/test/flaky/users.test.ts\n@@ -1 +1 @@\n-saveUser(); await sleep(10);\n+await saveUser();`,
    });

    expect(sawRejectionInPrompt).toBe(true);
    expect(proposal.branchName).toBe(branchNameFor("test/flaky/users.test.ts::saved user can be read back", 2));
    expect(proposal.filesEdited).toEqual(["test/flaky/users.test.ts"]);
    expect(readFileSync(filePath, "utf8")).toContain("await saveUser()");
  });
});
