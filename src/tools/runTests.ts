import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { TASKKILL } from "./binaries.ts";
import { ADAPTERS, findJsCli, parseJestLikeJson, resolveRunner, RUNNER_LABELS, type RunnerName } from "./runners.ts";

const IS_WINDOWS = process.platform === "win32";

/**
 * Stops a process and every process it started. On Linux and macOS, killing only the test runner's
 * main process can leave its worker processes running after a timeout.
 */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (IS_WINDOWS) execFileSync(TASKKILL, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    // Elsewhere the child leads its own process group (spawned detached), so -pid reaches the workers.
    else process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export type TestStatus = "passed" | "failed" | "skipped";

export interface TestResult {
  /** Stable id: "<file>::<full test name>". */
  id: string;
  file: string;
  name: string;
  status: TestStatus;
  durationMs: number;
  failureMessage?: string;
}

/** Kept for callers written before other runners existed: Vitest's report is Jest's format. */
export const parseVitestJson = parseJestLikeJson;

export interface RunTestsOptions {
  repoDir: string;
  runId: string;
  batchId: string;
  shuffleSeed: number;
  outputDir: string;
  timeoutMs: number;
  /** The framework to use; detected from the repo's files when left out. */
  runner?: RunnerName;
}

export interface RunTestsResult {
  results: TestResult[];
  reportPath: string;
  exitCode: number | null;
}

/** The Vitest CLI the repo under test would use. */
export const findVitestCli = (repoDir: string): string => findJsCli(repoDir, "vitest", "vitest", "vitest.mjs");

/**
 * Runs the repo's test suite once with a fixed shuffle seed, using the framework the repo uses
 * (see runners.ts). A non-zero exit caused by failing tests is normal; it is only an error when no
 * report was produced (setup failure, timeout, crash).
 */
export function runTests(opts: RunTestsOptions): Promise<RunTestsResult> {
  const repoDir = resolve(opts.repoDir);
  mkdirSync(opts.outputDir, { recursive: true });

  return new Promise((resolvePromise, reject) => {
    // Inside the executor, so a missing framework or tool rejects the promise instead of throwing.
    const adapter = opts.runner ? ADAPTERS[opts.runner] : resolveRunner(repoDir);
    const label = RUNNER_LABELS[adapter.name];
    const reportPath = resolve(join(opts.outputDir, `${opts.runId}-${opts.batchId}-${opts.shuffleSeed}.${adapter.reportExt}`));
    rmSync(reportPath, { force: true });
    adapter.prepare?.(repoDir);
    const plan = adapter.plan(repoDir, opts.shuffleSeed, reportPath);
    const stdout = plan.stdoutToReport ? openSync(reportPath, "w") : "ignore";
    const child = spawn(plan.command, plan.args, {
      cwd: repoDir,
      env: { ...process.env, SHUFFLE_SEED: String(opts.shuffleSeed), CI: "1", ...plan.env },
      stdio: ["ignore", stdout, "pipe"],
      detached: !IS_WINDOWS,
      windowsHide: true,
    });
    if (typeof stdout === "number") closeSync(stdout);

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });

    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
    };

    // On timeout, stop the whole tree and fail now, without waiting for the workers to close their output.
    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      settle(() => reject(new Error(`Test run timed out after ${opts.timeoutMs} ms; stopped ${label} and its workers. stderr: ${stderr.trim() || "<empty>"}`)));
    }, opts.timeoutMs);

    child.on("error", (err) => settle(() => reject(new Error(`Could not start ${label} (${plan.command}): ${err.message}`))));

    child.on("close", (exitCode) => {
      settle(() => {
        let results: TestResult[] | null;
        try {
          results = adapter.collect(repoDir, reportPath);
        } catch (err) {
          reject(new Error(`Could not read the ${label} report: ${(err as Error).message}`));
          return;
        }
        if (!results) {
          reject(new Error(`${label} run produced no report (exit ${exitCode}). stderr: ${stderr.trim() || "<empty>"}`));
          return;
        }
        resolvePromise({ results, reportPath, exitCode });
      });
    });
  });
}
