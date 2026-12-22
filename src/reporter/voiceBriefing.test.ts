import { describe, expect, test } from "vitest";
import type { History } from "../tools/history.ts";
import type { CycleResult, ShiftMeta } from "../workflow/shift.ts";
import type { AttemptOutcome, MorningReportInput, TestFixOutcome } from "./morningReport.ts";
import { runBriefing, shiftBriefing, spokenTestName, toTwiml } from "./voiceBriefing.ts";

const outcome = (o: Partial<TestFixOutcome>): TestFixOutcome => ({
  testId: "test/flaky/users.test.ts::loads users",
  failureRateBefore: 0.3,
  failuresBefore: 6,
  runsBefore: 20,
  failingSeeds: [1],
  status: "unresolved",
  attempts: [],
  finalReason: "boom",
  ...o,
});

const passed = (totalRuns: number): AttemptOutcome => ({ attempt: 2, branchName: "b", status: "passed", verification: { totalRuns } as never });
const cheat: AttemptOutcome = { attempt: 1, branchName: "b", status: "rejected_by_gate" };

const input = (outcomes: TestFixOutcome[], extra: Partial<MorningReportInput> = {}): MorningReportInput => ({
  runId: "r1",
  startedAt: "2026-12-21T00:00:00Z",
  finishedAt: "2026-12-21T06:30:00Z",
  detection: { totalRuns: 200, flaky: outcomes.map((o) => ({ id: o.testId })), alwaysFailing: [] } as never,
  outcomes,
  budget: { budgetUsd: 5, spentUsd: 0.01, inputTokens: 1, outputTokens: 1, calls: 1 },
  awaitingApproval: true,
  ...extra,
});

const words = (s: string) => s.split(/\s+/).length;

describe("spoken test names", () => {
  test("says the file's subject, not its path or extension", () => {
    expect(spokenTestName("test/flaky/cart.test.ts::adds an item")).toBe("the cart test");
    expect(spokenTestName("tests/test_jobs.py::test_retry")).toBe("the jobs test");
    expect(spokenTestName("jobs/jobs_test.go::TestQueue")).toBe("the jobs test");
    expect(spokenTestName("example.JobTest::runs")).toBe("the job test");
    expect(spokenTestName("test/pricing-random.test.ts::x")).toBe("the pricing random test");
    expect(spokenTestName("::")).toBe("one test");
  });
});

describe("run briefing", () => {
  test("a run with fixes and one failure: bad news first, the proof, nothing merged", () => {
    const text = runBriefing(
      input(
        [
          outcome({ testId: "test/flaky/cart.test.ts::a", status: "fixed", attempts: [cheat, passed(200)] }),
          outcome({ testId: "test/flaky/jobs.test.ts::b", status: "fixed", attempts: [passed(220)] }),
          outcome({ testId: "test/flaky/users.test.ts::c", status: "unresolved" }),
        ],
        { impact: { saved: { redBuildsPerMonth: 446.4, ciHoursPerMonth: 3 } } as never, resumesSurvived: 2 },
      ),
    );
    expect(text).toBe(
      "Good morning. This is Miro with your night shift report. Last night I found 3 flaky tests and fixed 2 of them. " +
        "One test needs you: the users test, which I could not fix. Every fix passed 200 shuffled reruns, and I blocked 1 cheat fix. " +
        "Nothing was merged. 2 fixes are waiting for your review. By my estimate, that means about 446 fewer red builds a month. " +
        "I was stopped and resumed 2 times, and lost no work. The full report is in the Miro app. Have a good day.",
    );
    expect(words(text)).toBeLessThanOrEqual(110);
  });

  test("a clean run says nothing needs you", () => {
    const text = runBriefing(input([outcome({ status: "fixed", attempts: [passed(20)] })]));
    expect(text).toContain("Last night I found 1 flaky test and fixed 1 of them.");
    expect(text).toContain("The fix passed 20 shuffled reruns.");
    expect(text).toContain("1 fix is waiting for your review.");
    expect(text).toContain("Nothing needs you this morning.");
  });

  test("a run with no flaky tests", () => {
    const text = runBriefing(input([]));
    expect(text).toContain("Last night I reran your tests 200 times and found no flaky tests.");
    expect(text).toContain("Nothing needs you this morning.");
    expect(text).not.toContain("fix");
  });

  test("names at most two tests, and mentions regressions and always-failing tests", () => {
    const open = ["a", "b", "c", "d"].map((n) => outcome({ testId: `test/${n}.test.ts::x`, status: "rejected", attempts: [cheat] }));
    const text = runBriefing(
      input(open, {
        regressions: [{ testId: "test/cart.test.ts::x", fixedIn: "r0", reason: "fails again" }],
        detection: { totalRuns: 10, flaky: open.map((o) => ({ id: o.testId })), alwaysFailing: [{ id: "z" }] } as never,
      }),
    );
    expect(text).toContain("4 tests need you: the a test, the b test and 2 more, which I could not fix.");
    expect(text).toContain("The cart test broke again after an earlier fix.");
    expect(text).toContain("1 test fails every time, so I left it alone.");
    expect(text).toContain("I blocked 4 cheat fixes.");
    expect(text).not.toContain("Nothing needs you");
    expect(words(text)).toBeLessThanOrEqual(110);
  });
});

describe("shift briefing", () => {
  const meta = { shiftId: "s1", startedAt: "2026-12-21T00:00:00Z", cycleCount: 9, resumes: 1 } as ShiftMeta;
  const cycle = (c: Partial<CycleResult>): CycleResult => ({ cycle: 1, runId: "r", status: "done", scheduledAt: "", finishedAt: "", flaky: 0, fixed: 0, rejected: 0, unresolved: 0, skipped: 0, rechecked: 0, regressions: [], ...c });

  test("leads with a regression caught during the shift", () => {
    const history: History = {
      version: 1,
      updatedAt: null,
      appliedRuns: [],
      tests: {
        "test/cart.test.ts::a": { testId: "test/cart.test.ts::a", state: "regressed", since: "", lastSeen: "", transitions: [{ from: "fixed", to: "regressed", at: "2026-12-21T03:00:00Z", reason: "failed again" }] as never },
      },
    };
    const text = shiftBriefing({ meta, cycles: [cycle({ fixed: 3 }), cycle({ cycle: 2, status: "failed" }), cycle({ cycle: 3, status: "skipped" })], history });
    expect(text).toContain("I worked through 2 of 9 check cycles overnight.");
    expect(text.indexOf("The cart test broke again after its fix.")).toBeLessThan(text.indexOf("I fixed and verified 3 flaky tests."));
    expect(text).toContain("1 cycle failed; the report says why.");
    expect(text).toContain("I was stopped and resumed 1 time, and lost no work.");
    expect(text).not.toContain("Nothing needs you");
  });

  test("a quiet shift", () => {
    const text = shiftBriefing({ meta: { ...meta, resumes: 0 }, cycles: [cycle({})], history: { version: 1, updatedAt: null, appliedRuns: [], tests: {} } });
    expect(text).toContain("I made no new fixes.");
    expect(text).toContain("Nothing needs you this morning.");
  });
});

describe("TwiML", () => {
  test("escapes the text and the voice", () => {
    const xml = toTwiml(`the <b> & "c" test`, `Polly.Joanna"/><Hangup/>`);
    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Say voice="Polly.Joanna&quot;/&gt;&lt;Hangup/&gt;">the &lt;b&gt; &amp; &quot;c&quot; test</Say></Response>',
    );
  });
});
