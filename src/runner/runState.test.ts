import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  acquireLock,
  assertRunId,
  batchFile,
  latestRun,
  readJson,
  runPaths,
  setLatestRun,
  writeJsonAtomic,
} from "./runState.ts";
import { tempDir } from "./testHelpers.ts";

describe("assertRunId", () => {
  test("accepts simple ids", () => {
    expect(assertRunId("run-12ab")).toBe("run-12ab");
  });

  test.each(["../etc", "a/b", "", "-x", "UPPER", "a".repeat(65)])("rejects %j", (id) => {
    expect(() => assertRunId(id)).toThrow("Invalid run id");
  });
});

test("runPaths keeps every file of a run inside its own directory", () => {
  const paths = runPaths("/state", "run-1");
  expect(paths.dir).toBe(join("/state", "runs", "run-1"));
  expect(batchFile(paths, 7)).toBe(join("/state", "runs", "run-1", "batches", "batch-00007.json"));
});

test("writeJsonAtomic creates the directory and leaves no temp file", () => {
  const dir = join(tempDir(), "nested");
  const file = join(dir, "value.json");
  writeJsonAtomic(file, { a: 1 });
  writeJsonAtomic(file, { a: 2 });
  expect(readJson<{ a: number }>(file)).toEqual({ a: 2 });
  expect(readdirSync(dir)).toEqual(["value.json"]);
});

test("latestRun returns the last run that was set", () => {
  const stateDir = join(tempDir(), "state");
  expect(latestRun(stateDir)).toBeUndefined();
  setLatestRun(stateDir, "run-1");
  setLatestRun(stateDir, "run-2");
  expect(latestRun(stateDir)).toBe("run-2");
});

describe("acquireLock", () => {
  const deadPid = () => {
    const child = spawnSync(process.execPath, ["-e", "0"]);
    return child.pid;
  };

  test("writes this process's pid and removes it on release", () => {
    const paths = runPaths(tempDir(), "run-1");
    const release = acquireLock(paths);
    expect(readFileSync(paths.lock, "utf8")).toBe(String(process.pid));
    release();
    expect(existsSync(paths.lock)).toBe(false);
  });

  test("takes over a lock left by a dead process", () => {
    const paths = runPaths(tempDir(), "run-1");
    acquireLock(paths)();
    writeFileSync(paths.lock, String(deadPid()));
    acquireLock(paths);
    expect(readFileSync(paths.lock, "utf8")).toBe(String(process.pid));
  });

  test("refuses a lock held by a live process unless forced", () => {
    const paths = runPaths(tempDir(), "run-1");
    acquireLock(paths)();
    writeFileSync(paths.lock, String(process.ppid));
    expect(() => acquireLock(paths)).toThrow(`already active in process ${process.ppid}`);
    acquireLock(paths, true);
    expect(readFileSync(paths.lock, "utf8")).toBe(String(process.pid));
  });

  test("release leaves a lock that another process has taken over", () => {
    const paths = runPaths(tempDir(), "run-1");
    const release = acquireLock(paths);
    writeFileSync(paths.lock, String(process.ppid));
    release();
    expect(readFileSync(paths.lock, "utf8")).toBe(String(process.ppid));
  });
});
