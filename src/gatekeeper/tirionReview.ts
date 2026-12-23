import type { SpendTracker } from "../agents/budget.ts";
import type { Diagnosis } from "../agents/detective.ts";
import { parseTirionResult, runTirionProcess, tirionModelFromEnv, type TirionFixOptions } from "../agents/tirionFixer.ts";
import type { Logger } from "../tools/log.ts";
import type { IntentReviewResult, ReviewComment } from "./intentReview.ts";

export interface TirionReviewOptions {
  runId: string;
  testId: string;
  attempt: number;
  repoDir: string;
  diff: string;
  diagnosis?: Diagnosis;
  budget?: SpendTracker;
  log?: Logger;
  tirionBin?: string;
  timeoutMs?: number;
  minConfidence?: number;
  execFn?: TirionFixOptions["execFn"];
}

/**
 * Headless read-only Tirion invocation (`--mode plan`) for adversarial diff review.
 * Tirion cannot edit files in plan mode and fails closed if it asks for permissions.
 */
export function buildTirionReviewArgs(prompt: string, timeoutMs: number): string[] {
  const seconds = Math.max(30, Math.min(180, Math.floor(timeoutMs / 1000) - 10));
  return [
    "--mode",
    "plan",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
    "--timeout",
    String(seconds),
    "--prompt",
    prompt,
  ];
}

export function buildTirionReviewPrompt(testId: string, attempt: number, diff: string, diagnosis?: Diagnosis): string {
  return [
    `You are Miro's independent Senior Code Reviewer running inside Tirion (read-only plan mode).`,
    `Audit this proposed fix for flaky test "${testId}" (Attempt #${attempt}). Do NOT edit any files.`,
    `Reject ANY fix that masks symptoms (sleeps, retries, raised timeouts, loosened assertions, skipped checks) or alters what the test contractually verifies.`,
    diagnosis
      ? `Detective diagnosis:\n- Category: ${diagnosis.category}\n- Root cause: ${diagnosis.rootCause}\n- Evidence: ${diagnosis.evidence}`
      : "",
    `\nUnified git diff:\n\`\`\`diff\n${diff}\n\`\`\``,
    `\nReply with ONLY a JSON object matching this exact schema (no markdown fences):`,
    `{"approved":true|false,"confidence":0-100,"riskLevel":"low"|"medium"|"high","preservesTestIntent":true|false,"fixesRootCause":true|false,"summary":"<2-sentence review>","comments":[{"file":"<path>","severity":"info"|"warning"|"blocker","comment":"<note>"}]}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function extractReviewJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Tirion intent reviewer did not return a JSON object.");
  }
  return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
}

/**
 * Runs Tirion in read-only plan mode to semantically audit a proposed fix diff.
 * Combines Sonar's Tirion coding agent with Miro's deterministic Gatekeeper and SonarQube Cloud.
 */
export async function reviewFixWithTirion(opts: TirionReviewOptions): Promise<IntentReviewResult> {
  opts.budget?.assertWithinBudget();
  const minConfidence = opts.minConfidence ?? 75;
  const bin = opts.tirionBin ?? process.env.NIGHTSHIFT_TIRION_BIN ?? "tirion";
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const prompt = buildTirionReviewPrompt(opts.testId, opts.attempt, opts.diff, opts.diagnosis);
  const exec = opts.execFn ?? runTirionProcess;

  const stdout = await exec(bin, buildTirionReviewArgs(prompt, timeoutMs), opts.repoDir, timeoutMs);
  const envelope = parseTirionResult(stdout);

  if (opts.budget && (envelope.inputTokens !== undefined || envelope.outputTokens !== undefined || envelope.costUsd !== undefined)) {
    opts.budget.record({
      label: `tirion-review:${opts.testId}:attempt-${opts.attempt}`,
      inputTokens: envelope.inputTokens,
      outputTokens: envelope.outputTokens,
      costUsd: envelope.costUsd,
    });
  }

  const obj = extractReviewJson(envelope.summary);
  const confidence = typeof obj.confidence === "number" ? Math.max(0, Math.min(100, Math.round(obj.confidence))) : 0;
  const riskLevel =
    obj.riskLevel === "low" || obj.riskLevel === "medium" || obj.riskLevel === "high" ? obj.riskLevel : "high";
  const preservesTestIntent = Boolean(obj.preservesTestIntent);
  const fixesRootCause = Boolean(obj.fixesRootCause);
  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "No review summary.";
  const comments: ReviewComment[] = Array.isArray(obj.comments)
    ? obj.comments
        .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
        .map((c): ReviewComment => ({
          file: typeof c.file === "string" ? c.file : "diff",
          severity: c.severity === "blocker" || c.severity === "warning" || c.severity === "info" ? c.severity : "info",
          comment: typeof c.comment === "string" ? c.comment : "",
        }))
        .filter((c) => c.comment.length > 0)
    : [];

  const hasBlocker = comments.some((c) => c.severity === "blocker");
  const approved =
    Boolean(obj.approved) && preservesTestIntent && fixesRootCause && riskLevel !== "high" && !hasBlocker && confidence >= minConfidence;

  opts.log?.append({
    type: "gate.intent_review",
    runId: opts.runId,
    testId: opts.testId,
    attempt: opts.attempt,
    backend: "tirion",
    model: tirionModelFromEnv(),
    ...(envelope.sessionId ? { sessionId: envelope.sessionId } : {}),
    approved,
    confidence,
    riskLevel,
    preservesTestIntent,
    fixesRootCause,
    comments: comments.length,
  });

  return { approved, confidence, riskLevel, preservesTestIntent, fixesRootCause, summary, comments };
}
