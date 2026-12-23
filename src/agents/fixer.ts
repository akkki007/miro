import { execFileSync } from "node:child_process";
import { trimChar } from "../tools/text.ts";
import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import { GIT } from "../tools/binaries.ts";
import type { Logger } from "../tools/log.ts";
import type { SpendTracker } from "./budget.ts";
import type { Diagnosis } from "./detective.ts";
import { createReadOnlyRepoTools, createScopedWriteTool, safeRepoPath } from "./repoTools.ts";

export interface FixAttemptOptions {
  runId: string;
  repoDir: string;
  diagnosis: Diagnosis;
  attempt: number;
  /** Additional files allowed to be edited (always merged with test file + diagnosis.filesToEdit). */
  allowedFiles?: string[];
  /** Rejection reasons from previous Gatekeeper or Verifier attempts. */
  previousRejectionReasons?: string[];
  provider: ModelProvider;
  budget: SpendTracker;
  log?: Logger;
  /** Optional custom diff generator (defaults to `git diff` in repoDir). */
  getDiffFn?: (repoDir: string) => string;
  /** Pre-formatted open SonarQube issues for the files involved (see formatSonarIssues). */
  sonarContext?: string;
  /** Other tests in the same fingerprint group: this one fix must make them pass too. */
  relatedTestIds?: string[];
}

export interface FixProposal {
  testId: string;
  attempt: number;
  branchName: string;
  filesEdited: string[];
  diff: string;
  summary: string;
}

const FIXER_INSTRUCTIONS = `You are the Night Shift Fixer agent.
Your job is to implement the smallest real fix for a diagnosed flaky test.
Rules:
1. Read the target file(s) with read_file before editing.
2. Use write_file to apply a minimal, clean fix ONLY to the allowed files.
3. NEVER cheat: do NOT skip/disable tests, delete assertions, add retries, add sleeps, raise timeouts, loosen assertions, or touch dependency files (package.json, requirements.txt, pyproject.toml, go.mod, pom.xml and their lock files).
4. Keep the diff under 40 lines.
5. After calling write_file, reply with a concise 1-2 sentence summary of what you changed and why.`;

/** Deterministic, git-safe branch name: `nightshift/<slug>-<attempt>`. */
export function branchNameFor(testId: string, attempt: number): string {
  const slug = trimChar(testId.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-").slice(0, 48);
  return `nightshift/${slug || "flaky-test"}-${attempt}`;
}

/** Captures the unstaged unified diff for `repoDir` relative to git HEAD. */
export function gitDiffInDir(repoDir: string): string {
  return execFileSync(GIT, ["diff", "--relative", "--", "."], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
}

/**
 * Runs the Omega Fixer agent for one attempt on a diagnosed flaky test.
 * Enforces allowed-file write scope, budget limits, and returns the unified diff.
 */
export async function proposeFix(opts: FixAttemptOptions): Promise<FixProposal> {
  opts.budget.assertWithinBudget();

  const testFile = opts.diagnosis.testId.split("::")[0] ?? "";
  const allowedSet = new Set<string>();
  for (const f of [testFile, ...opts.diagnosis.filesToEdit, ...(opts.allowedFiles ?? [])]) {
    if (f) allowedSet.add(safeRepoPath(opts.repoDir, f).rel);
  }
  const allowedFiles = [...allowedSet];
  const branchName = branchNameFor(opts.diagnosis.testId, opts.attempt);

  const filesEdited = new Set<string>();
  const readTools = createReadOnlyRepoTools(opts.repoDir);
  const writeTool = createScopedWriteTool(opts.repoDir, allowedFiles, (rel) => filesEdited.add(rel));

  const fixer = agent({
    id: "nightshift-fixer",
    name: "Night Shift Fixer",
    instructions: FIXER_INSTRUCTIONS,
    model: opts.provider.id,
    tools: [...readTools, writeTool],
  });

  opts.log?.append({
    type: "fixer.start",
    runId: opts.runId,
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    allowedFiles,
    backend: "omega",
  });

  const promptParts = [
    `Fix flaky test: ${opts.diagnosis.testId}`,
    `Attempt: ${opts.attempt}`,
    `Diagnosis category: ${opts.diagnosis.category}`,
    `Root cause: ${opts.diagnosis.rootCause}`,
    `Evidence: ${opts.diagnosis.evidence}`,
    `Suggested fix direction: ${opts.diagnosis.suggestedFix}`,
    `Allowed files to edit: ${allowedFiles.join(", ")}`,
  ];
  if (opts.relatedTestIds?.length) {
    promptParts.push(`This one fix must also make these tests pass (same root cause): ${opts.relatedTestIds.join(", ")}`);
  }

  if (opts.sonarContext) promptParts.push(`\n${opts.sonarContext}`);

  if (opts.previousRejectionReasons && opts.previousRejectionReasons.length > 0) {
    promptParts.push(
      `\nYour previous fix attempt was REJECTED for these reasons:\n- ${opts.previousRejectionReasons.join("\n- ")}\nAddress every rejection reason directly with a real root-cause fix.`,
    );
  }

  const output = await runAgent(fixer, promptParts.join("\n"), {
    providers: [opts.provider],
  });

  opts.budget.record({
    label: `fixer:${opts.diagnosis.testId}:attempt-${opts.attempt}`,
    inputTokens: output.usage?.inputTokens,
    outputTokens: output.usage?.outputTokens,
  });

  const getDiff = opts.getDiffFn ?? gitDiffInDir;
  const diff = getDiff(opts.repoDir);
  const editedList = [...filesEdited];

  opts.log?.append({
    type: "fixer.done",
    runId: opts.runId,
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    filesEdited: editedList,
    diffBytes: Buffer.byteLength(diff, "utf8"),
  });

  const summaryText =
    typeof output.content === "string"
      ? output.content
      : output.content.map((p) => ("text" in p ? p.text : "")).join("\n");

  return {
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    filesEdited: editedList,
    diff,
    summary: summaryText.trim(),
  };
}
