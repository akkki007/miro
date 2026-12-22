/**
 * The Morning Call's spoken briefing: what happened overnight, said in about 45 seconds.
 * Every fact comes from the run's own files (no model), so the call never says a number
 * the report does not. Bad news comes before good news, as in the Morning Report.
 */
import type { History } from "../tools/history.ts";
import type { ImpactEstimate } from "../tools/impact.ts";
import type { CycleResult, ShiftMeta } from "../workflow/shift.ts";
import type { MorningReportInput } from "./morningReport.ts";
import { splitTestId } from "./reportTheme.ts";
import { regressedDuringShift } from "./shiftReport.ts";

const GREETING = "Good morning. This is Miro with your night shift report.";
const GOODBYE = "The full report is in the Miro app. Have a good day.";
/** At most this many test names are read out; the rest are counted. */
const MAX_NAMES = 2;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const KNOWN_SUFFIX = /(\.(test|spec))?\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|java)$/i;

/**
 * A test id as it is said out loud: `test/flaky/cart.test.ts::adds an item` → "the cart test",
 * `tests/test_jobs.py::test_x` → "the jobs test", `example.JobTest::m` → "the job test".
 */
export function spokenTestName(id: string): string {
  const { file, name } = splitTestId(id);
  const base = (file || name).split(/[\\/]/).pop() ?? "";
  const stem = base.replace(KNOWN_SUFFIX, "").split(".").pop() ?? "";
  const words = stem
    .replace(/^test_|_test$/i, "")
    .replace(/Tests?$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? `the ${words} test` : "one test";
}

/** "the cart test", "the cart test and the jobs test", "the cart test, the jobs test and 2 more". */
function nameList(ids: string[]): string {
  const names = [...new Set(ids.map(spokenTestName))];
  const shown = names.slice(0, MAX_NAMES);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

function savedSentence(impact: ImpactEstimate | undefined): string | undefined {
  const builds = Math.round(impact?.saved.redBuildsPerMonth ?? 0);
  return builds > 0 ? `By my estimate, that means about ${plural(builds, "fewer red build")} a month.` : undefined;
}

const resumeSentence = (resumes: number | undefined) =>
  resumes ? `I was stopped and resumed ${plural(resumes, "time")}, and lost no work.` : undefined;

/** The briefing for one hunt (or one shift cycle). */
export function runBriefing(input: MorningReportInput): string {
  const flaky = input.detection.flaky.length;
  const fixed = input.outcomes.filter((o) => o.status === "fixed");
  const open = input.outcomes.filter((o) => o.status !== "fixed");
  const cheats = input.outcomes.reduce((n, o) => n + o.attempts.filter((a) => a.status === "rejected_by_gate").length, 0);
  const proofRuns = fixed
    .map((o) => o.attempts.find((a) => a.status === "passed")?.verification?.totalRuns)
    .filter((n): n is number => typeof n === "number" && n > 0);
  const broken = input.detection.alwaysFailing.length;
  const regressions = input.regressions ?? [];

  const lines = [GREETING];
  if (flaky === 0) {
    lines.push(`Last night I reran your tests ${plural(input.detection.totalRuns, "time")} and found no flaky tests.`);
  } else {
    lines.push(`Last night I found ${plural(flaky, "flaky test")} and fixed ${fixed.length} of them.`);
  }
  if (open.length) {
    lines.push(`${open.length === 1 ? "One test needs" : `${open.length} tests need`} you: ${nameList(open.map((o) => o.testId))}, which I could not fix.`);
  }
  if (regressions.length) {
    lines.push(`${capital(nameList(regressions.map((r) => r.testId)))} broke again after an earlier fix.`);
  }
  if (broken) lines.push(`${plural(broken, "test")} ${broken === 1 ? "fails" : "fail"} every time, so I left ${broken === 1 ? "it" : "them"} alone.`);
  if (fixed.length) {
    const proof = proofRuns.length ? ` passed ${Math.min(...proofRuns)} shuffled reruns` : " passed its reruns";
    lines.push(`${fixed.length === 1 ? "The fix" : "Every fix"}${proof}${cheats ? `, and I blocked ${plural(cheats, "cheat fix", "cheat fixes")}` : ""}.`);
    lines.push(
      input.awaitingApproval === false
        ? `${plural(fixed.length, "fix", "fixes")} ${fixed.length === 1 ? "is" : "are"} ready for review.`
        : `Nothing was merged. ${plural(fixed.length, "fix", "fixes")} ${fixed.length === 1 ? "is" : "are"} waiting for your review.`,
    );
  } else if (cheats) {
    lines.push(`I blocked ${plural(cheats, "cheat fix", "cheat fixes")}.`);
  }
  if (!open.length && !regressions.length && !broken) lines.push("Nothing needs you this morning.");
  const saved = savedSentence(input.impact);
  if (saved) lines.push(saved);
  const resumed = resumeSentence(input.resumesSurvived);
  if (resumed) lines.push(resumed);
  lines.push(GOODBYE);
  return lines.join(" ");
}

export interface ShiftBriefingInput {
  meta: ShiftMeta;
  cycles: CycleResult[];
  history: History;
}

/** The briefing for a whole overnight shift. */
export function shiftBriefing(input: ShiftBriefingInput, impact?: ImpactEstimate): string {
  const { meta, cycles, history } = input;
  const ran = cycles.filter((c) => c.status !== "skipped").length;
  const failed = cycles.filter((c) => c.status === "failed").length;
  const fixed = cycles.reduce((n, c) => n + c.fixed, 0);
  const regressed = regressedDuringShift(history, meta.startedAt);
  const stillFlaky = Object.values(history.tests).filter((t) => t.state === "flaky").map((t) => t.testId);

  const lines = [GREETING, `I worked through ${ran} of ${plural(meta.cycleCount, "check cycle")} overnight.`];
  if (regressed.length) lines.push(`${capital(nameList(regressed.map((r) => r.entry.testId)))} broke again after its fix. Please look at that first.`);
  if (stillFlaky.length) lines.push(`${stillFlaky.length === 1 ? "One test is" : `${stillFlaky.length} tests are`} still flaky: ${nameList(stillFlaky)}.`);
  if (failed) lines.push(`${plural(failed, "cycle")} failed; the report says why.`);
  lines.push(fixed ? `I fixed and verified ${plural(fixed, "flaky test")}. Nothing was merged; the fixes are waiting for your review.` : "I made no new fixes.");
  if (!regressed.length && !stillFlaky.length && !failed) lines.push("Nothing needs you this morning.");
  const saved = savedSentence(impact);
  if (saved) lines.push(saved);
  const resumed = resumeSentence(meta.resumes);
  if (resumed) lines.push(resumed);
  lines.push(GOODBYE);
  return lines.join(" ");
}

const xmlEscape = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

/** The TwiML Twilio plays: a short pause (so the start is not cut off), then the briefing. */
export function toTwiml(text: string, voice: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Say voice="${xmlEscape(voice)}">${xmlEscape(text)}</Say></Response>`;
}
