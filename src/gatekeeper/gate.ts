import type { ModelProvider } from "@future-agi/omega-core";
import type { SpendTracker } from "../agents/budget.ts";
import type { Diagnosis } from "../agents/detective.ts";
import type { Logger } from "../tools/log.ts";
import { checkDiffRules, type DiffRuleOptions, type GateViolation } from "./diffRules.ts";
import { reviewFixIntent, type IntentReviewResult } from "./intentReview.ts";
import { checkSonarGate, type SonarGateOptions, type SonarGateResult } from "./sonarGate.ts";
import { reviewFixWithTirion, type TirionReviewOptions } from "./tirionReview.ts";

export interface GateOptions {
  runId: string;
  testId: string;
  attempt: number;
  diff: string;
  diagnosis?: Diagnosis;
  diffRules?: DiffRuleOptions;
  reviewerProvider?: ModelProvider;
  /** Optional read-only Tirion reviewer (`--mode plan`) instead of the Omega model reviewer. */
  tirionReviewer?: Pick<TirionReviewOptions, "repoDir" | "tirionBin" | "timeoutMs" | "minConfidence" | "execFn">;
  budget?: SpendTracker;
  sonar?: SonarGateOptions;
  log?: Logger;
}

export interface GateDecision {
  passed: boolean;
  testId: string;
  attempt: number;
  changedLines: number;
  filesChanged: string[];
  violations: GateViolation[];
  intentReview?: IntentReviewResult;
  sonar: SonarGateResult;
  reasons: string[];
}

/**
 * Runs the 3-layer Gatekeeper check:
 * 1. Deterministic anti-cheat diff rules
 * 2. CodeRabbit-grade semantic intent review (when a reviewerProvider is supplied)
 * 3. SonarQube Cloud quality gate
 * Logs every decision and reason to the run's JSONL log.
 */
export async function evaluateGate(options: GateOptions): Promise<GateDecision> {
  const diffResult = checkDiffRules(options.diff, options.diffRules);
  const sonar = await checkSonarGate(options.sonar);

  // Only spend tokens on semantic intent review if deterministic anti-cheat rules pass.
  const intentReview =
    diffResult.passed && options.tirionReviewer
      ? await reviewFixWithTirion({
          runId: options.runId,
          testId: options.testId,
          attempt: options.attempt,
          diff: options.diff,
          diagnosis: options.diagnosis,
          budget: options.budget,
          log: options.log,
          ...options.tirionReviewer,
        })
      : diffResult.passed && options.reviewerProvider
        ? await reviewFixIntent({
            runId: options.runId,
            testId: options.testId,
            attempt: options.attempt,
            diff: options.diff,
            diagnosis: options.diagnosis,
            provider: options.reviewerProvider,
            budget: options.budget,
            log: options.log,
          })
        : undefined;

  const reasons: string[] = diffResult.violations.map((v) => `[${v.rule}] ${v.file ? `${v.file}: ` : ""}${v.message}`);
  if (intentReview && !intentReview.approved) {
    reasons.push(`[intent-review] ${intentReview.summary}`);
    for (const c of intentReview.comments.filter((x) => x.severity === "blocker")) {
      reasons.push(`[intent-review:${c.file}] ${c.comment}`);
    }
  }
  if (!sonar.passed) {
    reasons.push(`[sonar-gate] ${sonar.reason}`);
  }

  const passed = diffResult.passed && sonar.passed && (intentReview ? intentReview.approved : true);
  const decision: GateDecision = {
    passed,
    testId: options.testId,
    attempt: options.attempt,
    changedLines: diffResult.changedLines,
    filesChanged: diffResult.filesChanged,
    violations: diffResult.violations,
    ...(intentReview ? { intentReview } : {}),
    sonar,
    reasons,
  };

  options.log?.append({
    type: "gate.decision",
    runId: options.runId,
    testId: options.testId,
    attempt: options.attempt,
    passed,
    changedLines: diffResult.changedLines,
    filesChanged: diffResult.filesChanged,
    violations: diffResult.violations.map((v) => v.rule),
    intentConfidence: intentReview?.confidence ?? null,
    intentRisk: intentReview?.riskLevel ?? null,
    sonarStatus: sonar.status,
    reasons,
  });

  return decision;
}
