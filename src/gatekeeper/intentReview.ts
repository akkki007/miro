import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { SpendTracker } from "../agents/budget.ts";
import type { Diagnosis } from "../agents/detective.ts";
import type { Logger } from "../tools/log.ts";

export interface ReviewComment {
  file: string;
  severity: "info" | "warning" | "blocker";
  comment: string;
}

export interface IntentReviewResult {
  approved: boolean;
  /** 0-100 reviewer confidence that this fix solves the root cause safely. */
  confidence: number;
  riskLevel: "low" | "medium" | "high";
  preservesTestIntent: boolean;
  fixesRootCause: boolean;
  summary: string;
  comments: ReviewComment[];
  skipped?: boolean;
}

export interface IntentReviewOptions {
  runId: string;
  testId: string;
  attempt: number;
  diff: string;
  diagnosis?: Diagnosis;
  provider?: ModelProvider;
  budget?: SpendTracker;
  log?: Logger;
  /** Minimum confidence score (0-100) required to approve. Default 75. */
  minConfidence?: number;
}

const REVIEWER_INSTRUCTIONS = `You are Miro's Senior Code Reviewer (CodeRabbit-grade adversarial reviewer).
Your sole job is to protect human engineers' trust. You review a proposed fix for a flaky test and decide whether a senior engineer would confidently approve this PR without reservations.

Reject ANY fix that:
- Masks symptoms instead of fixing the root cause (e.g. arbitrary waits, looser checks, suppressing errors, skipping work).
- Changes what the test is actually asserting or weakens its behavioral contract.
- Introduces a new race condition, memory leak, or subtle edge-case bug.
- Makes unnecessary changes outside the scope of the root cause.

Respond with ONLY a valid JSON object matching this exact schema (no markdown fences):
{
  "approved": true | false,
  "confidence": 0-100,
  "riskLevel": "low" | "medium" | "high",
  "preservesTestIntent": true | false,
  "fixesRootCause": true | false,
  "summary": "<2-sentence senior engineer review summary explaining why this is trustworthy or why it is rejected>",
  "comments": [
    { "file": "<relative file path>", "severity": "info" | "warning" | "blocker", "comment": "<specific technical review note>" }
  ]
}`;

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Intent reviewer response did not contain a JSON object.");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

function parseReview(raw: unknown, minConfidence: number): IntentReviewResult {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Intent review must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const confidence = typeof obj.confidence === "number" ? Math.max(0, Math.min(100, Math.round(obj.confidence))) : 0;
  const riskLevel =
    obj.riskLevel === "low" || obj.riskLevel === "medium" || obj.riskLevel === "high" ? obj.riskLevel : "high";
  const preservesTestIntent = Boolean(obj.preservesTestIntent);
  const fixesRootCause = Boolean(obj.fixesRootCause);
  const rawApproved = Boolean(obj.approved);
  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "No review summary.";
  const comments: ReviewComment[] = Array.isArray(obj.comments)
    ? obj.comments
        .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
        .map((c): ReviewComment => ({
          file: typeof c.file === "string" ? c.file : "diff",
          severity:
            c.severity === "blocker" || c.severity === "warning" || c.severity === "info" ? c.severity : "info",
          comment: typeof c.comment === "string" ? c.comment : "",
        }))
        .filter((c) => c.comment.length > 0)
    : [];

  const hasBlocker = comments.some((c) => c.severity === "blocker");
  const approved =
    rawApproved &&
    preservesTestIntent &&
    fixesRootCause &&
    riskLevel !== "high" &&
    !hasBlocker &&
    confidence >= minConfidence;

  return {
    approved,
    confidence,
    riskLevel,
    preservesTestIntent,
    fixesRootCause,
    summary,
    comments,
  };
}

/**
 * Runs an independent Omega Reviewer agent to semantically audit a proposed fix
 * (CodeRabbit-grade intent & root-cause verification).
 */
export async function reviewFixIntent(opts: IntentReviewOptions): Promise<IntentReviewResult> {
  if (!opts.provider) {
    return {
      approved: true,
      confidence: 100,
      riskLevel: "low",
      preservesTestIntent: true,
      fixesRootCause: true,
      summary: "Semantic intent review skipped (no reviewer model configured).",
      comments: [],
      skipped: true,
    };
  }

  const minConfidence = opts.minConfidence ?? 75;
  opts.budget?.assertWithinBudget();

  const reviewer = agent({
    id: "nightshift-intent-reviewer",
    name: "Night Shift Senior Reviewer",
    instructions: REVIEWER_INSTRUCTIONS,
    model: opts.provider.id,
    tools: [],
  });

  const prompt = [
    `Review proposed fix for flaky test: ${opts.testId} (Attempt #${opts.attempt})`,
    opts.diagnosis
      ? `Detective diagnosis:\n- Category: ${opts.diagnosis.category}\n- Root cause: ${opts.diagnosis.rootCause}\n- Evidence: ${opts.diagnosis.evidence}\n- Suggested direction: ${opts.diagnosis.suggestedFix}`
      : "",
    `\nUnified git diff:\n\`\`\`diff\n${opts.diff}\n\`\`\``,
    `\nReturn ONLY the JSON review verdict.`,
  ]
    .filter(Boolean)
    .join("\n");

  const output = await runAgent(reviewer, prompt, { providers: [opts.provider] });
  opts.budget?.record({
    label: `intent-review:${opts.testId}:attempt-${opts.attempt}`,
    inputTokens: output.usage?.inputTokens,
    outputTokens: output.usage?.outputTokens,
  });

  const text =
    typeof output.content === "string"
      ? output.content
      : output.content.map((p) => ("text" in p ? p.text : "")).join("\n");
  const result = parseReview(extractJson(text), minConfidence);

  opts.log?.append({
    type: "gate.intent_review",
    runId: opts.runId,
    testId: opts.testId,
    attempt: opts.attempt,
    approved: result.approved,
    confidence: result.confidence,
    riskLevel: result.riskLevel,
    preservesTestIntent: result.preservesTestIntent,
    fixesRootCause: result.fixesRootCause,
    comments: result.comments.length,
  });

  return result;
}
