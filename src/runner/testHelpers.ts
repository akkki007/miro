import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestResult } from "../tools/runTests.ts";
import type { RunTestsFn } from "./batch.ts";
import type { RunMeta } from "./runState.ts";

export const tempDir = (prefix = "ns-test-"): string => mkdtempSync(join(tmpdir(), prefix));

export const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  runId: "run-a",
  repoDir: "demo-repo",
  reruns: 10,
  batchSize: 4,
  batchCount: 3,
  testTimeoutMs: 1_000,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const result = (id: string, status: TestResult["status"]): TestResult => ({
  id,
  file: "t.test.ts",
  name: id,
  status,
  durationMs: 1,
  ...(status === "failed" ? { failureMessage: `${id} broke` } : {}),
});

export interface FakeRunner {
  fn: RunTestsFn;
  /** Every suite run that was asked for, as "b<batch>-r<run>". */
  calls: string[];
}

/**
 * A test runner that needs no child process. "steady" always passes, "broken"
 * always fails and "flaky" fails on odd seeds. `failOn` makes one batch throw.
 */
export function fakeRunner(options: { failOn?: (batchIndex: number) => boolean } = {}): FakeRunner {
  const calls: string[] = [];
  const fn: RunTestsFn = async (opts) => {
    const [batch = "", run = ""] = opts.batchId.split("-");
    calls.push(`${batch}-${run}`);
    if (options.failOn?.(Number(batch.slice(1)))) throw new Error("Test run produced no report (exit 1). stderr: boom");
    return {
      results: [
        result("steady", "passed"),
        result("broken", "failed"),
        result("flaky", opts.shuffleSeed % 2 === 1 ? "failed" : "passed"),
      ],
      reportPath: join(opts.outputDir, "missing.json"),
      exitCode: 1,
    };
  };
  return { fn, calls };
}
