/**
 * Key 3 on the Morning Call: ask about last night out loud. The answer comes from an Omega agent
 * that sees only this run's own files (detection summary, diagnoses, outcomes, Gatekeeper
 * rejections, cost) and has no tools: it can read, never act. Short spoken answers, with a time
 * limit so Twilio never waits too long.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { TestFixOutcome } from "../reporter/morningReport.ts";
import { readJson } from "../runner/runState.ts";
import { loadHistory } from "../tools/history.ts";
import { loadRunOutcomes, pipelinePaths } from "../workflow/nightshift.ts";
import { isShift, loadCycles, loadShiftMeta } from "../workflow/shift.ts";
import { briefingFor } from "../workflow/callNow.ts";

/** About 6,000 tokens of context at most. */
const MAX_CONTEXT_CHARS = 24_000;
const MAX_ANSWER_CHARS = 500;

export const NOT_IN_LOG = "I don't have that in last night's log.";
export const TOO_SLOW = "Sorry, that took too long. The full answer is in the report.";

const INSTRUCTIONS = `You are Miro, answering the owner's questions on a phone call about last night's automated flaky-test hunt.
Answer ONLY from the run facts you are given. If the answer is not in them, say exactly: "${NOT_IN_LOG}"
Speak plainly: at most 60 words, no code, no markdown, no lists, no URLs. Say test names as words.
Never claim anything was merged: nothing is ever merged automatically.`;

const outcomeFacts = (o: TestFixOutcome) => ({
  test: o.testId,
  status: o.status,
  failureRateBefore: o.failureRateBefore,
  why: o.finalReason,
  ...(o.diagnosis ? { diagnosis: { category: o.diagnosis.category, rootCause: o.diagnosis.rootCause, suggestedFix: o.diagnosis.suggestedFix } } : {}),
  attempts: o.attempts.map((a) => ({
    attempt: a.attempt,
    result: a.status,
    ...(a.gate && !a.gate.passed ? { blockedBecause: a.gate.reasons.slice(0, 4) } : {}),
    ...(a.verification ? { verifiedRuns: a.verification.totalRuns, verifyFailures: a.verification.targetFailures } : {}),
    ...(a.error ? { error: a.error } : {}),
  })),
  ...(o.pr?.number ? { pullRequest: o.pr.number } : {}),
  ...(o.group ? { fixedTogetherWith: o.group.members.filter((m) => m !== o.testId) } : {}),
});

/** The facts the voice agent may use, as compact JSON, trimmed to fit. */
export function runContext(stateDir: string, logDir: string, runId: string): string {
  let facts: Record<string, unknown>;
  if (isShift(stateDir, runId)) {
    const meta = loadShiftMeta(stateDir, runId);
    const history = loadHistory(join(logDir, "history.json"));
    facts = {
      kind: "overnight shift",
      startedAt: meta.startedAt,
      cyclesPlanned: meta.cycleCount,
      crashResumes: meta.resumes,
      cycles: loadCycles(stateDir, runId).map((c) => ({ cycle: c.cycle, status: c.status, flaky: c.flaky, fixed: c.fixed, regressions: c.regressions.length, error: c.error })),
      tests: Object.values(history.tests).map((t) => ({ test: t.testId, state: t.state, failureRate: t.failureRate, lastOutcome: t.lastOutcome?.reason })),
    };
  } else {
    const paths = pipelinePaths(stateDir, runId);
    const { summary, outcomes } = loadRunOutcomes(stateDir, runId);
    const budget = existsSync(paths.budget) ? readJson<{ spentUsd?: number; budgetUsd?: number }>(paths.budget) : {};
    const meta = existsSync(paths.pipelineMeta) ? readJson<{ startedAt?: string; resumes?: number }>(paths.pipelineMeta) : {};
    facts = {
      kind: "hunt",
      startedAt: meta.startedAt,
      crashResumes: meta.resumes ?? 0,
      suiteReruns: summary?.totalRuns,
      testsSeen: summary?.testsSeen,
      flakyTests: summary?.flaky.map((f) => ({ test: f.id, failureRate: f.failureRate, sampleFailure: f.sampleFailure?.slice(0, 300) })),
      alwaysFailing: summary?.alwaysFailing.map((f) => f.id),
      outcomes: outcomes.map(outcomeFacts),
      costUsd: budget.spentUsd,
      budgetUsd: budget.budgetUsd,
      diagnosesWritten: existsSync(paths.diagnosesDir) ? readdirSync(paths.diagnosesDir).length : 0,
    };
  }
  let briefing = "";
  try {
    briefing = briefingFor(stateDir, logDir, runId);
  } catch {
    // No briefing yet: the facts are enough.
  }
  const text = JSON.stringify({ runId, briefing, ...facts });
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…(trimmed)` : text;
}

/** Something to say out loud: no markdown, URLs or code, and not too long. */
export function speakable(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/g, "the link in the report")
    .replace(/[`*_#>|[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return NOT_IN_LOG;
  if (plain.length <= MAX_ANSWER_CHARS) return plain;
  const cut = plain.slice(0, MAX_ANSWER_CHARS);
  const end = cut.lastIndexOf(". ");
  return end > 100 ? cut.slice(0, end + 1) : `${cut}…`;
}

export type AnswerFn = (question: string, context: string) => Promise<string>;

/** An answer function backed by an Omega agent with no tools. */
export function agentAnswerFn(provider: ModelProvider): AnswerFn {
  const voice = agent({ id: "nightshift-voice", name: "Miro on the phone", instructions: INSTRUCTIONS, model: provider.id, tools: [] });
  return async (question, context) => {
    const output = await runAgent(voice, `Run facts (JSON):\n${context}\n\nThe owner asks: ${question}`, { providers: [provider] });
    return typeof output.content === "string" ? output.content : output.content.map((p) => ("text" in p ? p.text : "")).join(" ");
  };
}

/** Answers within `timeoutMs`, or says it took too long. Never throws. */
export async function answerQuestion(answer: AnswerFn, question: string, context: string, timeoutMs = 8_000): Promise<{ text: string; outcome: "answered" | "timeout" | "error"; error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const result = await Promise.race([answer(question, context), timeout]);
    if (result === "timeout") return { text: TOO_SLOW, outcome: "timeout" };
    return { text: speakable(result), outcome: "answered" };
  } catch (err) {
    return { text: "Sorry, I couldn't answer that right now. The full report has the details.", outcome: "error", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

