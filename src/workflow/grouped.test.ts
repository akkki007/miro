import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import type { TestFixOutcome } from "../reporter/morningReport.ts";
import type { FlakinessStat } from "../tools/flakiness.ts";
import { readHandoffs } from "../tools/handoff.ts";
import type { VerificationSummary } from "../verifier/verify.ts";
import { resumeNightShift, startNightShift, triageFlaky, type NightShiftEnv, type TriageResult } from "./nightshift.ts";

const BOOK = "test/flaky/cart.test.ts::cart holds a single book";
const PEN = "test/flaky/cart.test.ts::cart holds a single pen";
const FIXED_CART = "export const createCart = () => ({ items: [] as string[] });\n";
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

/** Until src/cart.ts is fixed, "book" fails on odd seeds and "pen" on even ones, with the same assertion. */
const runTestsFn: RunTestsFn = async (opts) => {
  const fixed = readFileSync(join(opts.repoDir, "src/cart.ts"), "utf8").includes("createCart");
  const result = (id: string, fails: boolean, line: number, got: string, want: string) => ({
    id,
    file: "test/flaky/cart.test.ts",
    name: id.split("::")[1]!,
    status: (fails ? "failed" : "passed") as "failed" | "passed",
    durationMs: 3,
    ...(fails
      ? { failureMessage: `AssertionError: expected [ '${got}' ] to deeply equal [ '${want}' ]\n    at /work/repo/test/flaky/cart.test.ts:${line}:22` }
      : {}),
  });
  const odd = opts.shuffleSeed % 2 === 1;
  return {
    results: [
      result(BOOK, !fixed && odd, 10, "pen", "book"),
      result(PEN, !fixed && !odd, 18, "book", "pen"),
      { id: "test/healthy/ok.test.ts::ok", file: "test/healthy/ok.test.ts", name: "ok", status: "passed", durationMs: 1 },
    ],
    reportPath: join(opts.outputDir, "missing.json"),
    exitCode: fixed ? 0 : 1,
  };
};

function provider(id: string, handler: (req: ModelRequest) => ModelResponse): ModelProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    id,
    supports: ["text"],
    calls,
    async generate(req: ModelRequest) {
      calls.push(JSON.stringify(req.messages));
      return handler(req);
    },
  };
}

const detective = () =>
  provider("detective", () => ({
    content: JSON.stringify({
      testId: BOOK,
      category: "shared-concurrent-state",
      rootCause: "Both concurrent tests mutate the one shared cart.",
      evidence: "Each test sees the other's item.",
      suggestedFix: "Give each test its own cart via a factory in src/cart.ts.",
      filesToEdit: ["src/cart.ts"],
    }),
  }));

const fixer = () =>
  provider("fixer", (req) =>
    JSON.stringify(req.messages).includes("tool_result") || JSON.stringify(req.messages).includes('"role":"tool"')
      ? { content: "Replaced the shared cart with a createCart() factory." }
      : { content: "", toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "src/cart.ts", content: FIXED_CART } }] },
  );

const failing = (msg: string): ModelProvider => ({
  id: "down",
  supports: ["text"],
  async generate() {
    throw new Error(msg);
  },
});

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

function baseEnv(dir: string): NightShiftEnv {
  return {
    stateDir: join(dir, "state"),
    logDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    runTestsFn,
    getDiffFn: () => CART_DIFF,
    fixerBackend: "omega",
    skipApprovalPause: true,
    sonar: { token: "", requireSonar: false },
  };
}

const outcomes = (dir: string, runId: string): TestFixOutcome[] => {
  const outDir = join(dir, "state", "runs", runId, "outcomes");
  return readdirSync(outDir).sort().map((f) => JSON.parse(readFileSync(join(outDir, f), "utf8")) as TestFixOutcome);
};

// Each run copies a workspace and runs git, so allow for a busy machine.
describe("grouped fixes (one root cause, several flaky tests)", { timeout: 30_000 }, () => {
  test("one Detective call, one fix and one multi-target verification resolve both cart tests", async () => {
    const dir = tempDir("ns-group-");
    const repoDir = makeRepo(dir);
    const det = detective();
    const fix = fixer();

    const result = await startNightShift(config(repoDir), { ...baseEnv(dir), detectiveProvider: det, fixerProvider: fix }, "grp");

    expect(result.status).toBe("succeeded");
    expect(result.fixed).toBe(2);
    expect(det.calls).toHaveLength(1);
    expect(det.calls[0]).toContain(PEN); // the other member's failure is in the lead's prompt
    expect(fix.calls[0]).toContain(`This one fix must also make these tests pass (same root cause): ${PEN}`);

    const runDir = join(dir, "state", "runs", "grp");
    const triage = JSON.parse(readFileSync(join(runDir, "groups.json"), "utf8")) as TriageResult;
    expect(triage.groups).toHaveLength(1);
    expect(triage.groups[0]).toMatchObject({ lead: BOOK, members: [BOOK, PEN] });
    const groupId = triage.groups[0]!.groupId;

    const verifyDirs = readdirSync(join(runDir, "verify"));
    expect(verifyDirs).toHaveLength(1);
    const verification = JSON.parse(readFileSync(join(runDir, "verify", verifyDirs[0]!, "summary.json"), "utf8")) as VerificationSummary;
    expect(verification).toMatchObject({ passed: true, targetPasses: 6, targetTestIds: [BOOK, PEN] });

    const [book, pen] = outcomes(dir, "grp");
    expect(book).toMatchObject({ testId: BOOK, status: "fixed", group: { groupId, lead: BOOK, members: [BOOK, PEN] } });
    expect(pen).toMatchObject({ testId: PEN, status: "fixed", group: { groupId } });
    expect(pen?.finalReason).toContain("One fix resolved 2 tests.");
    expect(pen?.failuresBefore).toBeGreaterThan(0); // each member keeps its own detection numbers

    const log = readFileSync(result.logPath, "utf8");
    expect(log.match(/"type":"fixer.start"/g)).toHaveLength(1);
    expect(log).toContain('"type":"triage.done"');
    const handoffs = readHandoffs(result.logPath);
    expect(handoffs.every((h) => h.groupId === groupId && h.testId === BOOK)).toBe(true);
    expect(handoffs.map((h) => `${h.from}>${h.to}`)).toEqual([
      "runner>triage",
      "triage>detective",
      "detective>fixer",
      "fixer>gatekeeper",
      "gatekeeper>verifier",
      "verifier>reporter",
    ]);

    expect(log).toContain('"type":"impact.estimate"');
    const md = readFileSync(result.reportPath, "utf8");
    // Both tests fixed: every flaky-red build is gone in the "after" estimate.
    expect(md).toMatch(/\| Red CI builds \(estimate\) \| ≈ \d+ fewer red CI builds a month \(\d+% of CI runs go red from flakes, 0% after these fixes, at 600 runs a month\) \|/);
    expect(md).toMatch(/\| CI time \(estimate\) \| (?:< 1|≈ \d+) min of CI time saved a month \(Median suite run \d+\.\d s\) \|/);
    expect(md).toContain("> Estimate: assumes tests fail independently");
    expect(md).toContain("**1 fix resolved 2 tests** (`shared-concurrent-state`)");
    const html = readFileSync(result.reportPath.replace(/\.md$/, ".html"), "utf8");
    expect(html).toContain("1 fix resolved 2 tests");
    expect(html).toContain(`${BOOK} + 1 more (same root cause)`);
  });

  test("resume in the middle of a group: the diagnosis is reused, only the fix is retried", async () => {
    const dir = tempDir("ns-group-resume-");
    const repoDir = makeRepo(dir);
    const det = detective();

    const first = await startNightShift(
      config(repoDir),
      { ...baseEnv(dir), detectiveProvider: det, fixerProvider: failing("503 Service Unavailable") },
      "grp-resume",
    );
    expect(first.unresolved).toBe(2);
    expect(outcomes(dir, "grp-resume").every((o) => o.retryable && o.group?.members.length === 2)).toBe(true);

    const second = await resumeNightShift("grp-resume", { ...baseEnv(dir), detectiveProvider: det, fixerProvider: fixer() });
    expect(second.fixed).toBe(2);
    expect(det.calls).toHaveLength(1);
    // Triage and the Detective were not redone, so their hand-offs are not logged twice.
    const sent = readHandoffs(second.logPath).map((h) => `${h.from}>${h.to}`);
    expect(sent.filter((h) => h === "runner>triage" || h === "triage>detective" || h === "detective>fixer")).toHaveLength(3);
  });

  test("a member outcome lost in a crash is rebuilt from the lead's without running any agent", async () => {
    const dir = tempDir("ns-group-member-");
    const repoDir = makeRepo(dir);
    const done = await startNightShift(config(repoDir), { ...baseEnv(dir), detectiveProvider: detective(), fixerProvider: fixer() }, "grp-member");
    expect(done.fixed).toBe(2);

    const runDir = join(dir, "state", "runs", "grp-member");
    const penFile = readdirSync(join(runDir, "outcomes")).sort()[1]!; // 002-…: pen, the non-lead member
    rmSync(join(runDir, "outcomes", penFile));
    rmSync(join(runDir, "pipeline-checkpoint.json")); // crashed before the step after remediation was checkpointed
    const handoffsBefore = readHandoffs(done.logPath).length;

    const again = await resumeNightShift("grp-member", {
      ...baseEnv(dir),
      detectiveProvider: failing("must not be called"),
      fixerProvider: failing("must not be called"),
    });
    expect(again.fixed).toBe(2);
    expect(existsSync(join(runDir, "outcomes", penFile))).toBe(true);
    expect(outcomes(dir, "grp-member")[1]).toMatchObject({ testId: PEN, status: "fixed", group: { lead: BOOK } });
    expect(readHandoffs(done.logPath)).toHaveLength(handoffsBefore);
  });
});

describe("triage order", () => {
  const stat = (id: string, failureRate: number, sampleFailure: string): FlakinessStat => ({
    id,
    runs: 100,
    failures: failureRate * 100,
    failureRate,
    flaky: true,
    sampleFailure,
  });

  test("groups with open SonarQube issues in their files go first, then the worst failure rate", async () => {
    const flaky = [stat("test/a.test.ts::a", 0.4, "Error: a"), stat("test/b.test.ts::b", 0.1, "Error: b"), stat("test/c.test.ts::c", 0.2, "Error: c")];
    const fetchFn = (async (url: string) => {
      const hasIssue = decodeURIComponent(url).includes("p:test/b.test.ts");
      const issues = hasIssue ? [{ rule: "ts:S2", severity: "MAJOR", type: "BUG", message: "x", component: "p:test/b.test.ts" }] : [];
      return new Response(JSON.stringify({ issues }));
    }) as unknown as typeof fetch;

    const ranked = await triageFlaky(flaky, { token: "t", projectKey: "p", fetchFn });
    expect(ranked.groups.map((g) => g.lead)).toEqual(["test/b.test.ts::b", "test/a.test.ts::a", "test/c.test.ts::c"]);
    expect(ranked.groups[0]?.openSonarIssues).toBe(1);
    expect(ranked.order).toContain("1 group(s) have open SonarQube issues");

    const noSonar = await triageFlaky(flaky, { token: "" });
    expect(noSonar.groups.map((g) => g.lead)).toEqual(["test/a.test.ts::a", "test/c.test.ts::c", "test/b.test.ts::b"]);
    expect(noSonar.order).toContain("ordered by failure rate");
  });
});
