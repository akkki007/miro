import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Everything a resume needs to rebuild the exact same workflow. Written once at start. */
export interface RunMeta {
  runId: string;
  repoDir: string;
  reruns: number;
  batchSize: number;
  batchCount: number;
  testTimeoutMs: number;
  createdAt: string;
}

export interface RunPaths {
  dir: string;
  meta: string;
  checkpoint: string;
  batchesDir: string;
  reportsDir: string;
  summary: string;
  lock: string;
}

const RUN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Run ids become directory names, so only a safe character set is accepted. */
export function assertRunId(runId: string): string {
  if (!RUN_ID.test(runId)) {
    throw new Error(`Invalid run id "${runId}": use lowercase letters, digits and dashes (max 64 characters)`);
  }
  return runId;
}

export function runPaths(stateDir: string, runId: string): RunPaths {
  const dir = join(stateDir, "runs", assertRunId(runId));
  return {
    dir,
    meta: join(dir, "run.json"),
    checkpoint: join(dir, "checkpoint.json"),
    batchesDir: join(dir, "batches"),
    reportsDir: join(dir, "reports"),
    summary: join(dir, "summary.json"),
    lock: join(dir, "run.lock"),
  };
}

export const batchFile = (paths: RunPaths, batchIndex: number): string =>
  join(paths.batchesDir, `batch-${String(batchIndex).padStart(5, "0")}.json`);

/**
 * Writes to a temp file and renames it, so a kill mid-write leaves the previous
 * version intact instead of a half-written file.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

const latestFile = (stateDir: string) => join(stateDir, "latest");

export function setLatestRun(stateDir: string, runId: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(latestFile(stateDir), runId);
}

export function latestRun(stateDir: string): string | undefined {
  const file = latestFile(stateDir);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8").trim() || undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One process per run. A lock left by a dead process (the crash case) is taken
 * over; a lock held by a live process is refused unless `force` is set.
 * Returns a function that releases the lock.
 */
export function acquireLock(paths: RunPaths, force = false): () => void {
  mkdirSync(paths.dir, { recursive: true });
  if (existsSync(paths.lock)) {
    const holder = Number(readFileSync(paths.lock, "utf8").trim());
    if (Number.isInteger(holder) && holder !== process.pid && isAlive(holder) && !force) {
      throw new Error(
        `Run is already active in process ${holder}. If that process is not Night Shift (for example after a reboot), pass --force.`,
      );
    }
  }
  writeFileSync(paths.lock, String(process.pid));
  return () => {
    if (existsSync(paths.lock) && readFileSync(paths.lock, "utf8").trim() === String(process.pid)) {
      rmSync(paths.lock, { force: true });
    }
  };
}
