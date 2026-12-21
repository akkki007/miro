import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { findVitestCli, parseVitestJson, runTests } from "./runTests.ts";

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

  test("finds Vitest the way Node resolves packages: in the repo or a workspace root above it, never via npx", () => {
    const cli = findVitestCli(fixture);
    expect(cli.replaceAll("\\", "/")).toMatch(/\/node_modules\/vitest\/vitest\.mjs$/);
    expect(findVitestCli(resolve(import.meta.dirname, "../../demo-repo"))).toBe(cli); // npm workspace: hoisted
  });

  test("rejects with a clear message when the repo has no Vitest installed", async () => {
    const bare = mkdtempSync(join(tmpdir(), "ns-novitest-"));
    writeFileSync(join(bare, "package.json"), "{}");
    await expect(
      runTests({ repoDir: bare, runId: "t", batchId: "b3", shuffleSeed: 1, outputDir: outputDir(), timeoutMs: 5_000 }),
    ).rejects.toThrow("Vitest is not installed");
  });

  /** A repo whose "vitest" is a script we control. */
  function fakeVitestRepo(script: string): string {
    const repo = mkdtempSync(join(tmpdir(), "ns-fakevitest-"));
    writeFileSync(join(repo, "package.json"), "{}");
    mkdirSync(join(repo, "node_modules", "vitest"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "vitest", "package.json"), JSON.stringify({ name: "vitest", bin: { vitest: "fake.mjs" } }));
    writeFileSync(join(repo, "node_modules", "vitest", "fake.mjs"), script);
    return repo;
  }

  test("rejects when the run produces no report", { timeout: 30_000 }, async () => {
    const repo = fakeVitestRepo("process.exit(1);\n");
    await expect(
      runTests({ repoDir: repo, runId: "t", batchId: "b2", shuffleSeed: 1, outputDir: outputDir(), timeoutMs: 20_000 }),
    ).rejects.toThrow("produced no report (exit 1)");
  });

  // On Linux and macOS, killing only Vitest's main process can leave its workers running.
  test("on timeout, stops Vitest and every worker it started, and fails at once", { timeout: 30_000 }, async () => {
    const repo = fakeVitestRepo(
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });',
        'writeFileSync("worker.pid", String(worker.pid));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const started = Date.now();
    await expect(
      runTests({ repoDir: repo, runId: "t", batchId: "b4", shuffleSeed: 1, outputDir: outputDir(), timeoutMs: 3_000 }),
    ).rejects.toThrow("timed out after 3000 ms");
    expect(Date.now() - started).toBeLessThan(10_000);

    const workerPid = Number(readFileSync(join(repo, "worker.pid"), "utf8"));
    await new Promise((r) => setTimeout(r, 500));
    expect(() => process.kill(workerPid, 0)).toThrow(); // the worker is gone too
  });
});
