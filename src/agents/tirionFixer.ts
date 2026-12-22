import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Logger } from "../tools/log.ts";
import type { Diagnosis } from "./detective.ts";
import { branchNameFor, gitDiffInDir, type FixProposal } from "./fixer.ts";
import { safeRepoPath } from "./repoTools.ts";

const execFileAsync = promisify(execFile);

export interface TirionFixOptions {
  runId: string;
  repoDir: string;
  diagnosis: Diagnosis;
  attempt: number;
  allowedFiles?: string[];
  previousRejectionReasons?: string[];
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

const defaultExec: NonNullable<TirionFixOptions["execFn"]> = async (bin, args, cwd, timeoutMs) => {
  const { stdout } = await execFileAsync(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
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
    "Keep the diff under 40 changed lines. Do not commit. Reply with a 1-2 sentence summary.",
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
  const testFile = opts.diagnosis.testId.split("::")[0] ?? "";
  const allowed = new Set<string>();
  for (const f of [testFile, ...opts.diagnosis.filesToEdit, ...(opts.allowedFiles ?? [])]) {
    if (f) allowed.add(safeRepoPath(opts.repoDir, f).rel);
  }
  const allowedFiles = [...allowed];
  const branchName = branchNameFor(opts.diagnosis.testId, opts.attempt);
  const bin = opts.tirionBin ?? process.env.NIGHTSHIFT_TIRION_BIN ?? "tirion";
  const prompt = buildTirionPrompt(opts.diagnosis, opts.attempt, allowedFiles, opts.previousRejectionReasons ?? [], opts.sonarContext, opts.relatedTestIds);

  opts.log?.append({ type: "fixer.start", runId: opts.runId, testId: opts.diagnosis.testId, attempt: opts.attempt, branchName, allowedFiles, backend: "tirion" });

  const exec = opts.execFn ?? defaultExec;
  const stdout = await exec(bin, ["--prompt", prompt], opts.repoDir, opts.timeoutMs ?? 10 * 60_000);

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
  });

  return {
    testId: opts.diagnosis.testId,
    attempt: opts.attempt,
    branchName,
    filesEdited,
    diff,
    summary: stdout.trim().slice(-600) || "Tirion applied a fix.",
  };
}
