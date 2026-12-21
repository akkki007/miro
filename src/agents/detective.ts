import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { FlakinessStat } from "../tools/flakiness.ts";
import type { Logger } from "../tools/log.ts";
import type { SpendTracker } from "./budget.ts";
import { createReadOnlyRepoTools, safeRepoPath } from "./repoTools.ts";

export const FLAKE_CATEGORIES = [
  "timing-race",
  "test-order-leak",
  "shared-concurrent-state",
  "unseeded-randomness",
  "missing-await",
  "polling-timeout",
  "other",
] as const;

export type FlakeCategory = (typeof FLAKE_CATEGORIES)[number];

export interface Diagnosis {
  testId: string;
  category: FlakeCategory;
  rootCause: string;
  evidence: string;
  suggestedFix: string;
  filesToEdit: string[];
}

export interface DiagnoseOptions {
  runId: string;
  repoDir: string;
  flakyTest: FlakinessStat;
  failingSeeds: number[];
  provider: ModelProvider;
  budget: SpendTracker;
  log?: Logger;
  maxParseAttempts?: number;
  /** Pre-formatted open SonarQube issues for the files involved (see formatSonarIssues). */
  sonarContext?: string;
  /** Other flaky tests with the same failure fingerprint: diagnosed together, as one root cause. */
  relatedFailures?: FlakinessStat[];
}

/** Prompt block listing the other members of a fingerprint group. Empty when there are none. */
export function formatRelatedFailures(related: FlakinessStat[] = []): string {
  if (related.length === 0) return "";
  return [
    `These ${related.length} other flaky test(s) fail with the same fingerprint and very likely share this root cause. Find the one cause behind all of them, and list every file that needs a change for all of them to pass:`,
    ...related.map((r) => `- ${r.id} (${r.failures}/${r.runs} failed): ${(r.sampleFailure ?? "<no message>").split("\n")[0]}`),
  ].join("\n");
}

const DETECTIVE_INSTRUCTIONS = `You are the Night Shift Detective agent.
Your job is to diagnose the exact root cause of a flaky test using ONLY the read-only tools provided.
1. Inspect the flaky test file and every source module it imports.
2. Identify the real root cause (never suggest skipping tests, adding retries, increasing sleeps, raising timeouts, or loosening assertions).
3. Respond with ONLY a valid JSON object matching this exact schema (no markdown fences, no commentary):
{
  "testId": "<exact test id>",
  "category": "timing-race" | "test-order-leak" | "shared-concurrent-state" | "unseeded-randomness" | "missing-await" | "polling-timeout" | "other",
  "rootCause": "<concise explanation of why the test fails intermittently>",
  "evidence": "<file/line evidence and failure message correlation>",
  "suggestedFix": "<concrete minimal fix that solves the root cause without cheating>",
  "filesToEdit": ["<relative path inside repoDir>"]
}`;

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Detective response did not contain a JSON object.");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

/** Validates and normalizes a Detective JSON diagnosis against the schema. */
export function validateDiagnosis(raw: unknown, expectedTestId: string, repoDir: string): Diagnosis {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Diagnosis must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (typeof obj.category !== "string" || !FLAKE_CATEGORIES.includes(obj.category as FlakeCategory)) {
    errors.push(`category must be one of: ${FLAKE_CATEGORIES.join(", ")}`);
  }
  for (const field of ["rootCause", "evidence", "suggestedFix"] as const) {
    if (typeof obj[field] !== "string" || obj[field].trim().length === 0) {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  if (!Array.isArray(obj.filesToEdit) || obj.filesToEdit.length === 0) {
    errors.push("filesToEdit must be a non-empty array of relative file paths");
  }

  const normalizedFiles: string[] = [];
  if (Array.isArray(obj.filesToEdit)) {
    for (const f of obj.filesToEdit) {
      if (typeof f !== "string" || f.trim().length === 0) {
        errors.push("filesToEdit entries must be non-empty strings");
        continue;
      }
      try {
        normalizedFiles.push(safeRepoPath(repoDir, f.trim()).rel);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid diagnosis:\n- ${errors.join("\n- ")}`);
  }

  return {
    testId: typeof obj.testId === "string" && obj.testId.trim() ? obj.testId.trim() : expectedTestId,
    category: obj.category as FlakeCategory,
    rootCause: (obj.rootCause as string).trim(),
    evidence: (obj.evidence as string).trim(),
    suggestedFix: (obj.suggestedFix as string).trim(),
    filesToEdit: [...new Set(normalizedFiles)],
  };
}

/**
 * Runs the Omega Detective agent to diagnose one flaky test.
 * Retries malformed JSON output within `maxParseAttempts` and `budget`.
 */
export async function diagnoseFlakyTest(opts: DiagnoseOptions): Promise<Diagnosis> {
  const maxAttempts = opts.maxParseAttempts ?? 2;
  const tools = createReadOnlyRepoTools(opts.repoDir);
  const testFile = opts.flakyTest.id.split("::")[0] ?? "";

  const detective = agent({
    id: "nightshift-detective",
    name: "Night Shift Detective",
    instructions: DETECTIVE_INSTRUCTIONS,
    model: opts.provider.id,
    tools,
  });

  opts.log?.append({
    type: "detective.start",
    runId: opts.runId,
    testId: opts.flakyTest.id,
    failureRate: opts.flakyTest.failureRate,
    failingSeeds: opts.failingSeeds,
    ...(opts.relatedFailures?.length ? { relatedTestIds: opts.relatedFailures.map((r) => r.id) } : {}),
  });

  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    opts.budget.assertWithinBudget();

    const promptLines = [
      `Flaky test id: ${opts.flakyTest.id}`,
      `Test file: ${testFile}`,
      `Observed failures: ${opts.flakyTest.failures}/${opts.flakyTest.runs} (${(opts.flakyTest.failureRate * 100).toFixed(1)}%)`,
      `Failing shuffle seeds: ${opts.failingSeeds.join(", ") || "none recorded"}`,
      `Sample failure message:\n${opts.flakyTest.sampleFailure ?? "<none>"}`,
      `Use read_file on "${testFile}" and its imported source files, then return the JSON diagnosis.`,
    ];
    const related = formatRelatedFailures(opts.relatedFailures);
    if (related) promptLines.push(`\n${related}`);
    if (opts.sonarContext) promptLines.push(`\n${opts.sonarContext}`);
    if (lastError) {
      promptLines.push(`\nYour previous response failed validation:\n${lastError}\nReturn ONLY valid JSON matching the schema.`);
    }

    const output = await runAgent(detective, promptLines.join("\n"), {
      providers: [opts.provider],
    });

    opts.budget.record({
      label: `detective:${opts.flakyTest.id}:attempt-${attempt}`,
      inputTokens: output.usage?.inputTokens,
      outputTokens: output.usage?.outputTokens,
    });

    try {
      const rawText =
        typeof output.content === "string"
          ? output.content
          : output.content.map((p) => ("text" in p ? p.text : "")).join("\n");
      const parsed = extractJsonObject(rawText);
      const diagnosis = validateDiagnosis(parsed, opts.flakyTest.id, opts.repoDir);
      opts.log?.append({
        type: "detective.done",
        runId: opts.runId,
        testId: diagnosis.testId,
        category: diagnosis.category,
        filesToEdit: diagnosis.filesToEdit,
        attempt,
      });
      return diagnosis;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  opts.log?.append({
    type: "detective.failed",
    runId: opts.runId,
    testId: opts.flakyTest.id,
    error: lastError,
  });
  throw new Error(`Detective failed to produce a valid diagnosis for ${opts.flakyTest.id}: ${lastError}`);
}
