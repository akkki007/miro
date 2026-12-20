import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { parseVitestJson, runTests } from "./runTests.ts";

describe("parseVitestJson", () => {
  test("flattens files into stable ids and trims failure messages", () => {
    const results = parseVitestJson(
      {
        testResults: [
          {
            name: "/repo/test/a.test.ts",
            assertionResults: [
              { fullName: "suite works", status: "passed", duration: 3.6 },
              { fullName: "suite breaks", status: "failed", duration: null, failureMessages: ["l1\nl2\nl3\nl4"] },
              { fullName: "suite later", status: "pending" },
            ],
          },
        ],
      },
      "/repo",
    );

    expect(results).toEqual([
      { id: "test/a.test.ts::suite works", file: "test/a.test.ts", name: "suite works", status: "passed", durationMs: 4 },
      {
        id: "test/a.test.ts::suite breaks",
        file: "test/a.test.ts",
        name: "suite breaks",
        status: "failed",
        durationMs: 0,
        failureMessage: "l1\nl2\nl3",
      },
      { id: "test/a.test.ts::suite later", file: "test/a.test.ts", name: "suite later", status: "skipped", durationMs: 0 },
    ]);
  });
});

describe("runTests", () => {
  const fixture = resolve(import.meta.dirname, "__fixtures__/mini");
  const outputDir = () => mkdtempSync(join(tmpdir(), "ns-run-"));

  test("runs a real Vitest suite and reports each test", { timeout: 60_000 }, async () => {
    const { results, exitCode } = await runTests({
      repoDir: fixture,
      runId: "t",
      batchId: "b1",
      shuffleSeed: 7,
      outputDir: outputDir(),
      timeoutMs: 50_000,
    });

    expect(exitCode).not.toBe(0);
    expect(results.map((x) => [x.name, x.status])).toEqual([
      ["always passes", "passed"],
      ["always fails", "failed"],
    ]);
  });

  test("rejects when the run produces no report", { timeout: 60_000 }, async () => {
    await expect(
      runTests({ repoDir: fixture, runId: "t", batchId: "b2", shuffleSeed: 1, outputDir: outputDir(), timeoutMs: 1 }),
    ).rejects.toThrow("produced no report");
  });
});
