import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Logger } from "../tools/log.ts";
import type { SpendTracker } from "./budget.ts";
import type { Diagnosis } from "./detective.ts";
import { branchNameFor, gitDiffInDir, type FixProposal } from "./fixer.ts";
import { safeRepoPath } from "./repoTools.ts";

const execFileAsync = promisify(execFile);

export interface TirionResultEnvelope {
  summary: string;
  sessionId?: string;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  outcome?: string;
}

export interface TirionFixOptions {
  runId: string;
  repoDir: string;
  diagnosis: Diagnosis;
  attempt: number;
  allowedFiles?: string[];
  previousRejectionReasons?: string[];
  budget?: SpendTracker;
  log?: Logger;
  /** Tirion executable (default: `tirion`, or NIGHTSHIFT_TIRION_BIN). */
  tirionBin?: string;
  timeoutMs?: number;
  getDiffFn?: (repoDir: string) => string;
  sonarContext?: string;
  /** Other tests in the same fingerprint group: this one fix must make them pass too. */
  relatedTestIds?: string[];
  /** Injectable for tests: runs `bin args` in `cwd`, returns stdout. */
  execFn?: (bin: string, args: string[], cwd: string, timeoutMs: number) => Promise<string>;
}

/** Tirion's own default model is about 20 times the price of this one, and it spends from the user's key. */
export const DEFAULT_TIRION_MODEL = "gpt-6-luna";

/** A fix is a small edit: a runaway Tirion session must not burn credits for ten minutes. */
const MAX_TIRION_SECONDS = 420;

/**
 * The headless command line for one fix. Build mode with workspace access lets Tirion edit files in
 * the isolated workspace only. `fail-on-ask` makes a request for approval an error: an unattended
 * run has nobody to answer, and an error is retried by the Fixer's attempt loop.
 * `--format result-json` returns session id, tool counts, and token usage in one structured object.
 */
export function buildTirionArgs(prompt: string, timeoutMs: number): string[] {
  const seconds = Math.max(30, Math.min(MAX_TIRION_SECONDS, Math.floor(timeoutMs / 1000) - 15));
  return [
    "--mode",
    "build",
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

/** The model Tirion uses for a fix: TIRION_BUILD_BASE_MODEL, then NIGHTSHIFT_TIRION_MODEL, then the cheap default. */
export function tirionModelFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.TIRION_BUILD_BASE_MODEL?.trim() || env.NIGHTSHIFT_TIRION_MODEL?.trim() || DEFAULT_TIRION_MODEL;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * Parses Tirion's `--format result-json` stdout (or falls back cleanly to plain text).
 * Handles both snake_case and camelCase keys across Tirion CLI versions.
 */
export function parseTirionResult(stdout: string): TirionResultEnvelope {
  const trimmed = stdout.trim();
  if (!trimmed) return { summary: "" };
  const start = trimmed.lastIndexOf("\n{");
  const candidate = start >= 0 ? trimmed.slice(start + 1) : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      const usage = (typeof obj.usage === "object" && obj.usage !== null ? obj.usage : {}) as Record<string, unknown>;
      const tools = (typeof obj.tools === "object" && obj.tools !== null ? obj.tools : {}) as Record<string, unknown>;
      const summary =
        str(obj.result) ??
        str(obj.summary) ??
        str(obj.response) ??
        str(obj.output) ??
        str(obj.message) ??
        trimmed.slice(-600);
      const sessionId = str(obj.session_id) ?? str(obj.sessionId);
      const toolCalls = num(obj.tool_calls) ?? num(obj.toolCalls) ?? num(tools.total);
      const inputTokens = num(usage.input_tokens) ?? num(usage.inputTokens) ?? num(obj.input_tokens);
      const outputTokens = num(usage.output_tokens) ?? num(usage.outputTokens) ?? num(obj.output_tokens);
      const costUsd = num(obj.cost_usd) ?? num(obj.costUsd) ?? num(usage.cost_usd) ?? num(usage.costUsd);
      const outcome = str(obj.outcome) ?? str(obj.status);
      return {
        summary: summary.slice(-600),
        ...(sessionId ? { sessionId } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(outcome ? { outcome } : {}),
      };
    } catch {
      // Plain text stdout: fall through.
    }
  }
  return { summary: trimmed.slice(-600) };
}

/**
 * Runs Tirion and returns its stdout. Exit code 1 means "stopped short" (for example it could not run
 * the tests it wanted to run), but the edit it made is still in the workspace, so the output is returned
 * and the Gatekeeper and Verifier judge the diff. Every other failure (provider lost, timeout, bad
 * command line) is an error.
 */
export const runTirionProcess: NonNullable<TirionFixOptions["execFn"]> = async (bin, args, cwd, timeoutMs) => {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, TIRION_BUILD_BASE_MODEL: tirionModelFromEnv() },
    });
    return stdout;
  } catch (err) {
    const failure = err as { code?: unknown; stdout?: unknown };
    if (failure.code === 1 && typeof failure.stdout === "string") return failure.stdout;
    throw err;
  }
};

/** Builds the headless prompt handed to Tirion for one fix attempt. */
export function buildTirionPrompt(
  diagnosis: Diagnosis,
  attempt: number,
  allowedFiles: string[],
  previous: string[],
  sonarContext = "",
  relatedTestIds: string[] = [],
): string {
  const parts = [
    `Fix the flaky test ${diagnosis.testId} with the smallest real root-cause fix. Attempt ${attempt}.`,
    `Root cause: ${diagnosis.rootCause}`,
    `Evidence: ${diagnosis.evidence}`,
    `Suggested direction: ${diagnosis.suggestedFix}`,
    ...(relatedTestIds.length ? [`This one fix must also make these tests pass (same root cause): ${relatedTestIds.join(", ")}`] : []),
    `You may edit ONLY these files: ${allowedFiles.join(", ")}.`,
    "Never skip/disable tests, delete or loosen assertions, add retries or sleeps, raise timeouts, or touch dependency files (package.json, requirements.txt, pyproject.toml, go.mod, pom.xml and their lock files).",
    "Keep the diff under 40 changed lines. Do not commit.",
    "Do NOT run tests, install packages or start servers: this workspace has no test setup, and the harness reruns the tests itself. Make the edit, then reply with a 1-2 sentence summary.",
  ];
  if (sonarContext) parts.push(sonarContext);
  if (previous.length > 0) {
    parts.push(`Your previous attempt was REJECTED:\n- ${previous.join("\n- ")}\nAddress every reason.`);
  }
  return parts.join("\n");
}

/**
 * Fixer backend that hands the change to Tirion (Sonar's coding agent) headless via `tirion --prompt`.
 * Edits land in the isolated workspace; the Gatekeeper then enforces file scope and anti-cheat rules on the diff.
 */
export async function proposeFixWithTirion(opts: TirionFixOptions): Promise<FixProposal> {
  opts.budget?.assertWithinBudget();

  const testFile = opts.diagnosis.testId.split("::")[0] ?? "";
  const allowed = new Set<string>();
  for (const f of [testFile, ...opts.diagnosis.filesToEdit, ...(opts.allowedFiles ?? [])]) {
    if (f) allowed.add(safeRepoPath(opts.repoDir, f).rel);
  }
  const allowedFiles = [...allowed];
  const branchName = branchNameFor(opts.diagnosis.testId, opts.attempt);
  const bin = opts.tirionBin ?? process.env.NIGHTSHIFT_TIRION_BIN ?? "tirion";
  const model = tirionModelFromEnv();
  const prompt = buildTirionPrompt(opts.diagnosis, opts.attempt, allowedFiles, opts.previousRejectionReasons ?? [], opts.sonarContext, opts.relatedTestIds);

  opts.log?.append({ type: "fixer.start", runId: opts.runId, testId: opts.diagnosis.testId, attempt: opts.attempt, branchName, allowedFiles, backend: "tirion", model });

  const exec = opts.execFn ?? runTirionProcess;
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const stdout = await exec(bin, buildTirionArgs(prompt, timeoutMs), opts.repoDir, timeoutMs);
  const parsed = parseTirionResult(stdout);

  if (opts.budget && (parsed.inputTokens !== undefined || parsed.outputTokens !== undefined || parsed.costUsd !== undefined)) {
    opts.budget.record({
      label: `tirion-fixer:${opts.diagnosis.testId}:attempt-${opts.attempt}`,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      costUsd: parsed.costUsd,
    });
  }

  const diff = (opts.getDiffFn ?? gitDiffInDir)(opts.repoDir);
  const filesEdited = [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]);
  opts.log?.append({
    type: "fixer.done",
    runId: opts.runId,
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    filesEdited,
    diffBytes: Buffer.byteLength(diff, "utf8"),
    backend: "tirion",
    model,
    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
    ...(parsed.toolCalls !== undefined ? { toolCalls: parsed.toolCalls } : {}),
    ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
  });

  return {
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    filesEdited,
    diff,
    summary: parsed.summary || "Tirion applied a fix.",
  };
}
