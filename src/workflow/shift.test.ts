import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { loadHistory } from "../tools/history.ts";
import { cycleCountFor, parseInterval, resumeShift, startShift, type ShiftEnv } from "./shift.ts";

const BOOK = "test/flaky/cart.test.ts::cart holds a single book";
const PEN = "test/flaky/cart.test.ts::cart holds a single pen";
const CART_DIFF =
  "diff --git a/src/cart.ts b/src/cart.ts\n--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-export const cart = { items: [] as string[] };\n+export const createCart = () => ({ items: [] as string[] });\n";

function makeRepo(dir: string): string {
  const repoDir = join(dir, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "test/flaky"), { recursive: true });
  writeFileSync(join(repoDir, "src/cart.ts"), "export const cart = { items: [] as string[] };\n");
  writeFileSync(join(repoDir, "test/flaky/cart.test.ts"), "// two concurrent tests share one cart\n");
  return repoDir;
}

/** The cart tests are flaky until src/cart.ts is fixed; `world.broken` breaks the fix again (new code landed). */
function cartRunner(world: { broken: boolean }): RunTestsFn {
  return async (opts) => {
    const fixed = readFileSync(join(opts.repoDir, "src/cart.ts"), "utf8").includes("createCart");
    const odd = opts.shuffleSeed % 2 === 1;
    const bookFails = odd && (!fixed || world.broken);
    const penFails = !odd && !fixed;
    const r = (id: string, fails: boolean, line: number) => ({
      id,
      file: "test/flaky/cart.test.ts",
      name: id.split("::")[1]!,
      status: (fails ? "failed" : "passed") as "failed" | "passed",
      durationMs: 2,
      ...(fails ? { failureMessage: `AssertionError: expected [ 'x' ] to deeply equal [ 'y' ]\n    at /w/test/flaky/cart.test.ts:${line}:22` } : {}),
    });
    return {
      results: [r(BOOK, bookFails, 10), r(PEN, penFails, 18), { id: "test/ok.test.ts::ok", file: "test/ok.test.ts", name: "ok", status: "passed", durationMs: 1 }],
      reportPath: join(opts.outputDir, "missing.json"),
      exitCode: 0,
    };
  };
}

function provider(id: string, handler: (req: ModelRequest) => ModelResponse): ModelProvider & { calls: number } {
  const p = {
    id,
    supports: ["text" as const],
    calls: 0,
    async generate(req: ModelRequest) {
      p.calls += 1;
      return handler(req);
    },
  };
  return p;
}

const detective = () =>
  provider("detective", () => ({
    content: JSON.stringify({
      testId: BOOK,
      category: "shared-concurrent-state",
      rootCause: "Both tests share one cart.",
      evidence: "Each sees the other's item.",
      suggestedFix: "A cart per test.",
      filesToEdit: ["src/cart.ts"],
    }),
  }));

const fixer = () =>
  provider("fixer", (req) =>
    /tool_result|"role":"tool"/.test(JSON.stringify(req.messages))
      ? { content: "Use a createCart() factory." }
      : { content: "", toolCalls: [{ id: "w", name: "write_file", arguments: { path: "src/cart.ts", content: "export const createCart = () => ({ items: [] as string[] });\n" } }] },
  );

const config = (repoDir: string) => ({
  repoDir,
  runner: "vitest" as const,
  reruns: 10,
  batchSize: 5,
  verifyRuns: 6,
  maxFixAttempts: 1,
  budgetUsd: 5,
  testTimeoutMs: 5_000,
});

/** A fake clock: `sleep` moves time forward instead of waiting. */
function clockEnv(dir: string, world: { broken: boolean }, onSleep: (n: number) => void = () => {}) {
  let t = Date.parse("2026-12-22T07:30:00.000Z");
  let sleeps = 0;
  const env: ShiftEnv = {
    stateDir: join(dir, "state"),
    logDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    runTestsFn: cartRunner(world),
    getDiffFn: () => CART_DIFF,
    fixerBackend: "omega",
    sonar: { token: "", requireSonar: false },
    regressionRuns: 4,
    now: () => new Date(t),
    sleep: async (ms) => {
      onSleep(++sleeps);
      t += ms;
    },
  };
  return env;
}

const events = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("overnight shift", { timeout: 60_000 }, () => {
  test("cycles on schedule, skips work an earlier cycle did, and catches a fix that regressed", async () => {
    const dir = tempDir("ns-shift-");
    const world = { broken: false };
    // Before cycle 3, new code lands that breaks the cart fix.
    const env = clockEnv(dir, world, (n) => {
      if (n === 2) world.broken = true;
    });
    const det = detective();
    const posts: string[] = [];
    const alert = {
      webhookUrl: "https://hooks.example/secret",
      fetchFn: async (_url: string, init: { body: string }) => {
        posts.push((JSON.parse(init.body) as { text: string }).text);
        return { ok: true, status: 200 };
      },
    };

    const result = await startShift(config(makeRepo(dir)), { hours: 0.05, intervalMs: 60_000 }, { ...env, detectiveProvider: det, fixerProvider: fixer(), alert }, "shift-t1");

    expect(result.status).toBe("succeeded");
    expect(result.cycles.map((c) => [c.cycle, c.status, c.fixed, c.skipped, c.rechecked, c.regressions.length])).toEqual([
      [1, "done", 2, 0, 0, 0], // grouped fix for both cart tests
      [2, "done", 0, 2, 1, 0], // fix re-checked and held; both tests left alone
      [3, "done", 0, 0, 1, 2], // fix broke: both regressed, hunted again (and not fixable now)
    ]);
    expect(result.cycles.map((c) => c.startedAt)).toEqual(["2026-12-22T07:30:00.000Z", "2026-12-22T07:31:00.000Z", "2026-12-22T07:32:00.000Z"]);
    expect(det.calls).toBe(2); // cycle 1 and the re-hunt in cycle 3; never in cycle 2

    const history = loadHistory(result.historyPath);
    expect(history.appliedRuns).toEqual(["shift-t1-c1", "shift-t1-c2", "shift-t1-c3"]);
    expect(history.tests[BOOK]?.state).toBe("regressed");
    expect(history.tests[BOOK]?.transitions.map((x) => `${x.from}>${x.to}@${x.runId}`)).toEqual([
      "null>flaky@shift-t1-c1",
      "flaky>fixed@shift-t1-c1",
      "fixed>regressed@shift-t1-c3",
    ]);
    expect(history.tests[PEN]?.state).toBe("regressed");

    const log = events(result.logPath);
    expect(log.filter((e) => e.type === "shift.sleep").map((e) => e.cycle)).toEqual([2, 3]);
    expect(log.filter((e) => e.type === "shift.recheck").map((e) => [e.cycle, e.held])).toEqual([[2, true], [3, false]]);
    expect(log.filter((e) => e.type === "shift.cycle.done")).toHaveLength(3);
    expect(log.every((e) => typeof e.ts === "string")).toBe(true);

    const shiftReport = readFileSync(result.reportPath, "utf8");
    expect(shiftReport).toContain("## Regressed since last fix (2)");
    expect(shiftReport).toContain("| Regressions caught by the regression watch | 2 |");
    const shiftHtml = readFileSync(result.reportPath.replace(/\.md$/, ".html"), "utf8");
    // Numbers are glued to their nouns with no-break spaces.
    expect(shiftHtml.replaceAll("\u00a0", " ")).toContain("Good morning. <span class=\"then\">2 verified fixes, 2 regressions caught.</span>");
    expect(shiftHtml).toContain('<a href="shift-t1-c3.html">Open report</a>');

    const cycle2 = readFileSync(join(dir, "reports", "shift-t1-c2.md"), "utf8");
    expect(cycle2).toContain("## Handled in an Earlier Cycle (2)");
    const cycle3 = readFileSync(join(dir, "reports", "shift-t1-c3.html"), "utf8");
    expect(cycle3).toContain("2 verified fixes stopped holding on newer code.");

    // One alert for the whole shift, none per cycle.
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("2 verified fixes, 2 regressions caught in 3 of 3 cycles");
    expect(posts[0]).toContain(`${BOOK}: regressed`);
  });

  test("a shift that dies between cycles resumes from its checkpoint without re-running finished cycles", async () => {
    const dir = tempDir("ns-shift-kill-");
    const world = { broken: false };
    let alive = false;
    const env = clockEnv(dir, world, () => {
      if (!alive) throw new Error("simulated kill while sleeping before cycle 2");
    });
    const det = detective();
    // The machine is kept awake for each process's part of the shift, and always let go.
    const awake = { started: 0, stopped: 0 };
    const keepAwake = () => {
      awake.started += 1;
      return { method: "test", active: true, stop: () => { awake.stopped += 1; } };
    };
    const providers = { detectiveProvider: det, fixerProvider: fixer(), keepAwake };

    const first = await startShift(config(makeRepo(dir)), { hours: 0.05, intervalMs: 60_000 }, { ...env, ...providers }, "shift-t2");
    expect(first.status).toBe("failed");
    expect(first.cycles.map((c) => c.cycle)).toEqual([1]);

    alive = true; // the restarted process
    const second = await resumeShift("shift-t2", { ...env, ...providers });
    expect(second.status).toBe("succeeded");
    expect(second.cycles.map((c) => [c.cycle, c.status, c.startedAt])).toEqual([
      [1, "done", "2026-12-22T07:30:00.000Z"],
      [2, "done", "2026-12-22T07:31:00.000Z"],
      [3, "done", "2026-12-22T07:32:00.000Z"],
    ]);
    expect(det.calls).toBe(1); // cycle 1's diagnosis was never repeated

    const log = events(second.logPath);
    expect(log.filter((e) => e.type === "shift.cycle.start").map((e) => e.cycle)).toEqual([1, 2, 3]);
    expect(log.find((e) => e.type === "shift.resumed")).toMatchObject({ completedCycles: 1 });
    expect(log.filter((e) => e.type === "shift.resumed")).toHaveLength(1);
    expect(loadHistory(second.historyPath).appliedRuns).toEqual(["shift-t2-c1", "shift-t2-c2", "shift-t2-c3"]);
    expect(awake).toEqual({ started: 2, stopped: 2 });
    expect(log.filter((e) => e.type === "shift.keep_awake")).toHaveLength(2);
  });
});

describe("shift options", () => {
  test("interval parsing and cycle count", () => {
    expect(parseInterval("45m")).toBe(2_700_000);
    expect(parseInterval("1h")).toBe(3_600_000);
    expect(parseInterval("90s")).toBe(90_000);
    expect(() => parseInterval("soon")).toThrow("--interval");
    expect(cycleCountFor(7, 2_700_000)).toBe(10);
    expect(cycleCountFor(0.05, 60_000)).toBe(3);
  });
});
