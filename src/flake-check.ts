// Usage: node src/flake-check.ts [runs=30]
// Reruns the demo repo's suite and prints each test's failure rate.
import { randomUUID } from "node:crypto";
import { summarize } from "./tools/flakiness.ts";
import { createLogger } from "./tools/log.ts";
import { runTests, type TestResult } from "./tools/runTests.ts";
import config from "../nightshift.config.ts";

const runs = Number(process.argv[2] ?? 30);
if (!Number.isInteger(runs) || runs <= 0) {
  console.error("runs must be a positive integer");
  process.exit(2);
}

const runId = `flakecheck-${randomUUID().slice(0, 8)}`;
const log = createLogger("runs/flake-check.jsonl");
log.append({ type: "flake_check.start", runId, runs, repoDir: config.repoDir });

const all: TestResult[][] = [];
for (let i = 1; i <= runs; i++) {
  const seed = Math.floor(Math.random() * 2 ** 31);
  const { results } = await runTests({
    repoDir: config.repoDir,
    runId,
    batchId: `run${i}`,
    shuffleSeed: seed,
    outputDir: ".nightshift/reports",
    timeoutMs: config.testTimeoutMs,
  });
  const failed = results.filter((r) => r.status === "failed").length;
  log.append({ type: "flake_check.run", runId, run: i, seed, failed });
  all.push(results);
  process.stdout.write(`run ${i}/${runs}: ${failed} failed\n`);
}

const stats = summarize(all);
log.append({ type: "flake_check.done", runId, flaky: stats.filter((s) => s.flaky).map((s) => s.id) });

console.log("\nfailure rate  test");
for (const s of stats) {
  if (s.failures === 0) continue;
  console.log(`${(s.failureRate * 100).toFixed(0).padStart(5)}%       ${s.id}`);
}
console.log(`\n${stats.filter((s) => s.failures === 0).length} tests never failed.`);
