import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { TASKKILL } from "./binaries.ts";

const IS_WINDOWS = process.platform === "win32";

/**
 * Stops a process and every process it started. On Linux and macOS, killing only Vitest's main
 * process can leave its worker processes running after a timeout.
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

interface VitestAssertion {
  fullName: string;
  status: string;
  duration?: number | null;
  failureMessages?: string[];
}

interface VitestJson {
  testResults: { name: string; assertionResults: VitestAssertion[] }[];
}

const toStatus = (s: string): TestStatus => (s === "passed" ? "passed" : s === "failed" ? "failed" : "skipped");

/** Converts Vitest's JSON report into flat, stable per-test results. */
export function parseVitestJson(report: VitestJson, repoDir: string): TestResult[] {
  return report.testResults.flatMap((file) => {
    const rel = relative(repoDir, file.name).split("\\").join("/");
    return file.assertionResults.map((a) => {
      const result: TestResult = {
        id: `${rel}::${a.fullName}`,
        file: rel,
        name: a.fullName,
        status: toStatus(a.status),
        durationMs: Math.round(a.duration ?? 0),
      };
      const message = a.failureMessages?.[0];
      if (message) result.failureMessage = message.split("\n").slice(0, 3).join("\n");
      return result;
    });
  });
}

export interface RunTestsOptions {
  repoDir: string;
  runId: string;
  batchId: string;
  shuffleSeed: number;
  outputDir: string;
  timeoutMs: number;
}

export interface RunTestsResult {
  results: TestResult[];
  reportPath: string;
  exitCode: number | null;
}

/**
 * The Vitest CLI the repo under test would use: its own install, or one in a parent folder (an npm
 * workspace root), found the way Node resolves packages. Running it with this Node needs no shell
 * and no PATH lookup, and works on Windows, where `npx` (a .cmd script) cannot be spawned.
 */
export function findVitestCli(repoDir: string): string {
  const requireFromRepo = createRequire(join(resolve(repoDir), "package.json"));
  let pkgPath: string;
  try {
    pkgPath = requireFromRepo.resolve("vitest/package.json");
  } catch {
    throw new Error(`Vitest is not installed for ${repoDir}. Run npm install in the repo (or its workspace root).`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.vitest ?? "vitest.mjs");
  return join(dirname(pkgPath), bin);
}

/**
 * Runs the repo's Vitest suite once with a fixed shuffle seed. A non-zero exit
 * caused by failing tests is normal; it is only an error when no report was
 * produced (setup failure, timeout, crash).
 */
export function runTests(opts: RunTestsOptions): Promise<RunTestsResult> {
  const repoDir = resolve(opts.repoDir);
  mkdirSync(opts.outputDir, { recursive: true });
  const reportPath = resolve(join(opts.outputDir, `${opts.runId}-${opts.batchId}-${opts.shuffleSeed}.json`));

  return new Promise((resolvePromise, reject) => {
    // Inside the executor, so a missing Vitest rejects the promise instead of throwing.
    const vitestCli = findVitestCli(repoDir);
    const child = spawn(process.execPath, [vitestCli, "run", "--reporter=json", `--outputFile=${reportPath}`], {
      cwd: repoDir,
      env: { ...process.env, SHUFFLE_SEED: String(opts.shuffleSeed), CI: "1" },
      stdio: ["ignore", "ignore", "pipe"],
      detached: !IS_WINDOWS,
      windowsHide: true,
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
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
      settle(() => reject(new Error(`Test run timed out after ${opts.timeoutMs} ms; stopped Vitest and its workers. stderr: ${stderr.trim() || "<empty>"}`)));
    }, opts.timeoutMs);

    child.on("error", (err) => settle(() => reject(err)));

    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!existsSync(reportPath)) {
        reject(new Error(`Test run produced no report (exit ${exitCode}). stderr: ${stderr.trim() || "<empty>"}`));
        return;
      }
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as VitestJson;
      resolvePromise({ results: parseVitestJson(report, repoDir), reportPath, exitCode });
    });
  });
}
