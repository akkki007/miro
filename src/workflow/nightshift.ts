import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  approvalStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type ModelProvider,
} from "@future-agi/omega-core";
import { BudgetExceededError, SpendTracker } from "../agents/budget.ts";
import { diagnoseFlakyTest, type Diagnosis } from "../agents/detective.ts";
import { branchNameFor, proposeFix } from "../agents/fixer.ts";
import { proposeFixWithTirion } from "../agents/tirionFixer.ts";
import { createEnvModelProvider } from "../agents/provider.ts";
import type { NightShiftConfig } from "../config.ts";
import { evaluateGate } from "../gatekeeper/gate.ts";
import type { SonarGateOptions } from "../gatekeeper/sonarGate.ts";
import { fetchSonarIssues, formatSonarIssues } from "../gatekeeper/sonarIssues.ts";
import {
  writeMorningReport,
  type AttemptOutcome,
  type MorningReportInput,
  type TestFixOutcome,
} from "../reporter/morningReport.ts";
import { openIdempotentPr, type GhRunner } from "../reporter/pr.ts";
import type { RunTestsFn } from "../runner/batch.ts";
import { resumeDetection, startDetection, type DetectionSummary } from "../runner/detect.ts";
import {
  acquireLock,
  assertRunId,
  readJson,
  runPaths,
  setLatestRun,
  writeJsonAtomic,
} from "../runner/runState.ts";
import { createLogger } from "../tools/log.ts";
import { verifyFix } from "../verifier/verify.ts";

export interface NightShiftPipelineMeta {
  runId: string;
  config: NightShiftConfig;
  startedAt: string;
  maxRuntimeMs: number;
  publishPrs: boolean;
  publishIssue: boolean;
  resumes: number;
}

interface SavedPipelineCheckpoint {
  savedAt: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

export interface NightShiftEnv {
  stateDir: string;
  logDir: string;
  reportsDir: string;
  detectiveProvider?: ModelProvider;
  fixerProvider?: ModelProvider;
  /** Fixer backend: "tirion" hands edits to Tirion headless; "omega" uses the Omega Fixer agent (default). */
  fixerBackend?: "omega" | "tirion";
  tirionExecFn?: (bin: string, args: string[], cwd: string, timeoutMs: number) => Promise<string>;
  reviewerProvider?: ModelProvider;
  runTestsFn?: RunTestsFn;
  getDiffFn?: (repoDir: string) => string;
  sonar?: SonarGateOptions;
  ghFn?: GhRunner;
  publishPrs?: boolean;
  publishIssue?: boolean;
  maxRuntimeMs?: number;
  /** Skip the final Omega approval pause (useful in automated tests; default false). */
  skipApprovalPause?: boolean;
  force?: boolean;
  now?: () => Date;
}

export interface NightShiftResult {
  runId: string;
  status: "awaiting_approval" | "succeeded" | "failed";
  reportPath: string;
  logPath: string;
  fixed: number;
  rejected: number;
  unresolved: number;
  error?: string;
}

/**
 * The complete Night Shift Omega workflow:
 *   detect → remediate (Detective + Fixer + Gatekeeper + Verifier + PR) → morning_report → human_approval → output
 */
export function nightshiftWorkflow(requireApproval = true): AgentWorkflow {
  const steps = [
    inputStep(),
    toolStep("detect", "run_detect", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("remediate", "run_remediation", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("morning_report", "write_morning_report", { arguments: { runId: "{{input.runId}}" } }),
    ...(requireApproval
      ? [
          approvalStep("human_approval", {
            required: true,
            reason: "Review Night Shift PRs and Morning Report before merging. Nothing is auto-merged.",
          }),
        ]
      : []),
    outputStep("final", { inputFrom: "nodes.morning_report.content" }),
  ];

  return defineWorkflow({
    id: "nightshift-full-pipeline",
    name: "Night Shift flaky-test hunter",
    steps,
  }).workflow;
}

/** Provider rejections that no retry can fix: abort the run so the user sees it instead of 7 "unresolved" rows. */
export function isAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(401|403)\b|incorrect api key|invalid api key|invalid_api_key/i.test(msg);
}

const AUTH_HELP = "The model provider rejected the API key. Fix OPENAI_API_KEY / OPENROUTER_API_KEY in .env, then run `nightshift resume` to continue.";

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "test";

function pipelinePaths(stateDir: string, runId: string) {
  const base = runPaths(stateDir, runId);
  return {
    ...base,
    pipelineMeta: join(base.dir, "pipeline.json"),
    pipelineCheckpoint: join(base.dir, "pipeline-checkpoint.json"),
    budget: join(base.dir, "budget.json"),
    diagnosesDir: join(base.dir, "diagnoses"),
    outcomesDir: join(base.dir, "outcomes"),
    workspacesDir: join(base.dir, "workspaces"),
    prsRegistry: join(base.dir, "prs.json"),
  };
}

function prepareIsolatedWorkspace(sourceRepoDir: string, targetDir: string): string {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(resolve(sourceRepoDir), targetDir, {
    recursive: true,
    filter: (src) => !src.includes("node_modules") && !src.includes(".nightshift") && !src.endsWith("/.git"),
  });
  // Initialize a standalone baseline git repo so `git diff` captures only the Fixer's edits
  // even when `targetDir` lives inside the gitignored `.nightshift/` directory.
  execFileSync("git", ["init", "-q"], { cwd: targetDir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: targetDir, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=nightshift", "-c", "user.email=nightshift@local", "commit", "-q", "-m", "baseline"],
    { cwd: targetDir, stdio: "ignore" },
  );
  return targetDir;
}

async function executePipeline(
  meta: NightShiftPipelineMeta,
  env: NightShiftEnv,
  isResume: boolean,
): Promise<NightShiftResult> {
  const now = env.now ?? (() => new Date());
  const paths = pipelinePaths(env.stateDir, meta.runId);
  const logPath = join(env.logDir, `${meta.runId}.jsonl`);
  const log = createLogger(logPath, now);
  const reportPath = join(env.reportsDir, `${meta.runId}.md`);
  const budget = new SpendTracker({
    path: paths.budget,
    runId: meta.runId,
    budgetUsd: meta.config.budgetUsd,
    log,
  });

  const runDetect = tool({
    name: "run_detect",
    description: "Run or resume flaky-test detection and return counts and summary path.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      if (existsSync(paths.summary)) {
        const s = readJson<DetectionSummary>(paths.summary);
        return { summaryPath: paths.summary, flakyCount: s.flaky.length, totalRuns: s.totalRuns, reused: true };
      }
      const detEnv = {
        stateDir: env.stateDir,
        logDir: env.logDir,
        runTestsFn: env.runTestsFn,
        now,
        force: true,
      };
      const outcome = existsSync(paths.meta)
        ? await resumeDetection(meta.runId, detEnv)
        : await startDetection(meta.config, detEnv, meta.runId);
      if (outcome.status !== "succeeded" || !outcome.summary) {
        throw new Error(`Detection failed: ${outcome.error ?? "unknown error"}`);
      }
      return {
        summaryPath: paths.summary,
        flakyCount: outcome.summary.flaky.length,
        totalRuns: outcome.summary.totalRuns,
        reused: false,
      };
    },
  });

  const runRemediation = tool({
    name: "run_remediation",
    description: "Diagnose, fix, gate-check, verify, and open idempotent PRs for each flaky test.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const summary = readJson<DetectionSummary>(paths.summary);
      const detectiveProvider = env.detectiveProvider ?? createEnvModelProvider("reviewer");
      const fixerBackend = env.fixerBackend ?? (process.env.NIGHTSHIFT_FIXER === "tirion" ? "tirion" : "omega");
      const fixerProvider = fixerBackend === "omega" ? (env.fixerProvider ?? createEnvModelProvider("fixer")) : undefined;
      const reviewerProvider = env.reviewerProvider ?? (env.detectiveProvider ? undefined : detectiveProvider);
      const deadlineMs = new Date(meta.startedAt).getTime() + meta.maxRuntimeMs;

      let fixed = 0;
      let rejected = 0;
      let unresolved = 0;

      for (let i = 0; i < summary.flaky.length; i++) {
        const flakyTest = summary.flaky[i];
        const outcomeFile = join(paths.outcomesDir, `${String(i + 1).padStart(3, "0")}-${slug(flakyTest.id)}.json`);
        const existing = existsSync(outcomeFile) ? readJson<TestFixOutcome>(outcomeFile) : null;
        if (existing && !existing.retryable) {
          if (existing.status === "fixed") fixed += 1;
          else if (existing.status === "rejected") rejected += 1;
          else unresolved += 1;
          continue;
        }

        const failingSeeds = summary.failingSeeds[flakyTest.id] ?? [];

        if (now().getTime() >= deadlineMs) {
          const timedOut: TestFixOutcome = {
            testId: flakyTest.id,
            failureRateBefore: flakyTest.failureRate,
            failuresBefore: flakyTest.failures,
            runsBefore: flakyTest.runs,
            failingSeeds,
            status: "unresolved",
            attempts: [],
            finalReason: "Max runtime limit reached before starting remediation.",
          };
          writeJsonAtomic(outcomeFile, timedOut);
          unresolved += 1;
          continue;
        }

        // Step 1: Detective (persisted so resume never re-spends tokens)
        const diagFile = join(paths.diagnosesDir, `${String(i + 1).padStart(3, "0")}-${slug(flakyTest.id)}.json`);
        let diagnosis: Diagnosis;
        const detectiveIssues = await fetchSonarIssues([flakyTest.id.split("::")[0] ?? ""], env.sonar);
        try {
          if (existsSync(diagFile)) {
            diagnosis = readJson<Diagnosis>(diagFile);
          } else {
            diagnosis = await diagnoseFlakyTest({
              runId: meta.runId,
              repoDir: meta.config.repoDir,
              flakyTest,
              failingSeeds,
              sonarContext: formatSonarIssues(detectiveIssues),
              provider: detectiveProvider,
              budget,
              log,
            });
            writeJsonAtomic(diagFile, diagnosis);
          }
        } catch (err) {
          if (isAuthError(err)) throw new Error(AUTH_HELP);
          const msg = err instanceof Error ? err.message : String(err);
          const failedDiag: TestFixOutcome = {
            testId: flakyTest.id,
            failureRateBefore: flakyTest.failureRate,
            failuresBefore: flakyTest.failures,
            runsBefore: flakyTest.runs,
            failingSeeds,
            status: "unresolved",
            attempts: [],
            finalReason: err instanceof BudgetExceededError ? msg : `Diagnosis failed: ${msg}`,
            // Provider/auth/network failures are transient: a resume must retry them.
            retryable: !(err instanceof BudgetExceededError),
          };
          writeJsonAtomic(outcomeFile, failedDiag);
          unresolved += 1;
          continue;
        }

        // SonarQube issues for every file the Fixer may touch (test file + diagnosed files).
        const sonarIssues = await fetchSonarIssues(
          [flakyTest.id.split("::")[0] ?? "", ...diagnosis.filesToEdit],
          env.sonar,
        );
        const sonarContext = formatSonarIssues(sonarIssues);
        if (sonarIssues.length > 0) {
          log.append({ type: "sonar.issues", runId: meta.runId, testId: flakyTest.id, count: sonarIssues.length });
        }

        // Step 2: Bounded Fix → Gate → Verify loop
        const attempts: AttemptOutcome[] = [];
        const previousRejectionReasons: string[] = [];
        let testOutcome: TestFixOutcome | null = null;

        for (let attempt = 1; attempt <= meta.config.maxFixAttempts; attempt++) {
          if (now().getTime() >= deadlineMs) {
            testOutcome = {
              testId: flakyTest.id,
              failureRateBefore: flakyTest.failureRate,
              failuresBefore: flakyTest.failures,
              runsBefore: flakyTest.runs,
              failingSeeds,
              status: "unresolved",
              diagnosis,
              attempts,
              finalReason: "Max runtime limit reached during fix attempts.",
            };
            break;
          }

          const branchName = branchNameFor(flakyTest.id, attempt);
          const workspaceDir = prepareIsolatedWorkspace(
            meta.config.repoDir,
            join(paths.workspacesDir, `${slug(flakyTest.id)}-a${attempt}`),
          );

          try {
            const proposal =
              fixerBackend === "tirion"
                ? await proposeFixWithTirion({
                    runId: meta.runId,
                    repoDir: workspaceDir,
                    diagnosis,
                    attempt,
                    previousRejectionReasons,
                    log,
                    sonarContext,
                    getDiffFn: env.getDiffFn,
                    execFn: env.tirionExecFn,
                  })
                : await proposeFix({
                    runId: meta.runId,
                    repoDir: workspaceDir,
                    diagnosis,
                    attempt,
                    previousRejectionReasons,
                    provider: fixerProvider!,
                    budget,
                    log,
                    sonarContext,
                    getDiffFn: env.getDiffFn,
                  });

            // Gatekeeper runs first (fast anti-cheat + optional semantic intent review + SonarQube check)
            const testFile = flakyTest.id.split("::")[0] ?? "";
            const gate = await evaluateGate({
              runId: meta.runId,
              testId: flakyTest.id,
              attempt,
              diff: proposal.diff,
              diagnosis,
              diffRules: {
                maxChangedLines: 40,
                allowedFiles: [...new Set([testFile, ...diagnosis.filesToEdit].filter(Boolean))],
              },
              reviewerProvider,
              budget,
              sonar: env.sonar,
              log,
            });

            if (!gate.passed) {
              attempts.push({ attempt, branchName, status: "rejected_by_gate", diff: proposal.diff, gate });
              previousRejectionReasons.push(...gate.reasons);
              continue;
            }

            // Verifier runs verifyRuns shuffled reruns (checkpointed on Omega)
            const verification = await verifyFix({
              runId: meta.runId,
              verifyId: `${slug(flakyTest.id)}-a${attempt}`,
              targetTestId: flakyTest.id,
              repoDir: workspaceDir,
              verifyRuns: meta.config.verifyRuns,
              batchSize: meta.config.batchSize,
              failingSeeds,
              knownFlakyTestIds: summary.flaky.map((f) => f.id),
              testTimeoutMs: meta.config.testTimeoutMs,
              stateDir: env.stateDir,
              logDir: env.logDir,
              runTestsFn: env.runTestsFn,
              now,
            });

            if (!verification.passed) {
              attempts.push({
                attempt,
                branchName,
                status: "failed_verification",
                diff: proposal.diff,
                gate,
                verification,
              });
              previousRejectionReasons.push(verification.reason);
              continue;
            }

            // Both Gatekeeper and Verifier passed → open idempotent PR
            const pr = openIdempotentPr({
              evidence: {
                runId: meta.runId,
                testId: flakyTest.id,
                branchName,
                failureRateBefore: flakyTest.failureRate,
                failuresBefore: flakyTest.failures,
                runsBefore: flakyTest.runs,
                failingSeeds,
                diagnosis,
                verification,
                gate,
                fixSummary: proposal.summary,
              },
              repoDir: workspaceDir,
              registryPath: paths.prsRegistry,
              dryRun: !meta.publishPrs,
              ghFn: env.ghFn,
              log,
              now,
            });

            attempts.push({ attempt, branchName, status: "passed", diff: proposal.diff, gate, verification });
            testOutcome = {
              testId: flakyTest.id,
              failureRateBefore: flakyTest.failureRate,
              failuresBefore: flakyTest.failures,
              runsBefore: flakyTest.runs,
              failingSeeds,
              status: "fixed",
              sonarIssues,
              diagnosis,
              attempts,
              pr,
              finalReason: `Verified ${verification.targetPasses}/${verification.expectedRuns} and passed Gatekeeper.`,
            };
            break;
          } catch (err) {
            if (isAuthError(err)) throw new Error(AUTH_HELP);
            const msg = err instanceof Error ? err.message : String(err);
            attempts.push({ attempt, branchName, status: "error", error: msg });
            if (err instanceof BudgetExceededError) {
              testOutcome = {
                testId: flakyTest.id,
                failureRateBefore: flakyTest.failureRate,
                failuresBefore: flakyTest.failures,
                runsBefore: flakyTest.runs,
                failingSeeds,
                status: "unresolved",
                diagnosis,
                attempts,
                finalReason: msg,
              };
              break;
            }
            previousRejectionReasons.push(msg);
          } finally {
            rmSync(workspaceDir, { recursive: true, force: true });
          }
        }

        if (!testOutcome) {
          const allGateRejected = attempts.length > 0 && attempts.every((a) => a.status === "rejected_by_gate");
          testOutcome = {
            testId: flakyTest.id,
            failureRateBefore: flakyTest.failureRate,
            failuresBefore: flakyTest.failures,
            runsBefore: flakyTest.runs,
            failingSeeds,
            status: allGateRejected ? "rejected" : "unresolved",
            retryable: attempts.length > 0 && attempts.every((a) => a.status === "error"),
            sonarIssues,
            diagnosis,
            attempts,
            finalReason:
              previousRejectionReasons[previousRejectionReasons.length - 1] ??
              `Exhausted ${meta.config.maxFixAttempts} fix attempt(s).`,
          };
        }

        writeJsonAtomic(outcomeFile, testOutcome);
        if (testOutcome.status === "fixed") fixed += 1;
        else if (testOutcome.status === "rejected") rejected += 1;
        else unresolved += 1;
      }

      return { fixed, rejected, unresolved, outcomesDir: paths.outcomesDir };
    },
  });

  const writeReportTool = tool({
    name: "write_morning_report",
    description: "Generate the Morning Report Markdown file (and optional GitHub issue).",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const detection = readJson<DetectionSummary>(paths.summary);
      const outcomes: TestFixOutcome[] = detection.flaky.map((f, i) => {
        const file = join(paths.outcomesDir, `${String(i + 1).padStart(3, "0")}-${slug(f.id)}.json`);
        return readJson<TestFixOutcome>(file);
      });

      const reportInput: MorningReportInput = {
        runId: meta.runId,
        startedAt: meta.startedAt,
        finishedAt: now().toISOString(),
        detection,
        outcomes,
        budget: budget.snapshot(),
        resumesSurvived: meta.resumes,
        awaitingApproval: !env.skipApprovalPause,
      };
      const published = writeMorningReport({
        input: reportInput,
        reportPath,
        repoDir: meta.config.repoDir,
        publishIssue: meta.publishIssue,
        ghFn: env.ghFn,
        log,
      });

      return {
        reportPath: published.reportPath,
        fixed: outcomes.filter((o) => o.status === "fixed").length,
        rejected: outcomes.filter((o) => o.status === "rejected").length,
        unresolved: outcomes.filter((o) => o.status === "unresolved").length,
      };
    },
  });

  const tools = new ToolRegistry();
  tools.register(runDetect);
  tools.register(runRemediation);
  tools.register(writeReportTool);

  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    const saved: SavedPipelineCheckpoint = {
      savedAt: now().toISOString(),
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    };
    writeJsonAtomic(paths.pipelineCheckpoint, saved);
    log.append({
      type: "pipeline.checkpoint.saved",
      runId: meta.runId,
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completedNodes: event.checkpoint.completedNodeIds.length,
    });
  };

  const workflow = nightshiftWorkflow(!env.skipApprovalPause);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    maxSupersteps: 20,
    onEvent,
  });

  // If any outcome came from a transient error, resuming from the (post-remediation) checkpoint
  // would skip the retry, so re-enter the workflow instead: detect/remediate are idempotent.
  const hasRetryable =
    existsSync(paths.summary) &&
    readJson<DetectionSummary>(paths.summary).flaky.some((f, i) => {
      const file = join(paths.outcomesDir, `${String(i + 1).padStart(3, "0")}-${slug(f.id)}.json`);
      return existsSync(file) && readJson<TestFixOutcome>(file).retryable === true;
    });

  const output =
    isResume && !hasRetryable && existsSync(paths.pipelineCheckpoint)
      ? await (async () => {
          const saved = readJson<SavedPipelineCheckpoint>(paths.pipelineCheckpoint);
          log.append({
            type: "pipeline.resumed",
            runId: meta.runId,
            checkpointId: saved.checkpoint.id,
            superstep: saved.checkpoint.superstep,
          });
          return runner.resume(workflow, { input: { runId: meta.runId } }, {
            checkpoint: saved.checkpoint,
            runId: saved.workflowRunId,
          });
        })()
      : await runner.run(workflow, { input: { runId: meta.runId } });

  const detection = existsSync(paths.summary) ? readJson<DetectionSummary>(paths.summary) : null;
  const outcomes: TestFixOutcome[] = detection
    ? detection.flaky
        .map((f, i) => join(paths.outcomesDir, `${String(i + 1).padStart(3, "0")}-${slug(f.id)}.json`))
        .filter((file) => existsSync(file))
        .map((file) => readJson<TestFixOutcome>(file))
    : [];

  const fixed = outcomes.filter((o) => o.status === "fixed").length;
  const rejected = outcomes.filter((o) => o.status === "rejected").length;
  const unresolved = outcomes.filter((o) => o.status === "unresolved").length;

  if (output.status === "waiting") {
    log.append({ type: "pipeline.awaiting_approval", runId: meta.runId, reportPath, fixed, rejected, unresolved });
    return { runId: meta.runId, status: "awaiting_approval", reportPath, logPath, fixed, rejected, unresolved };
  }
  if (output.status === "succeeded") {
    log.append({ type: "pipeline.done", runId: meta.runId, reportPath, fixed, rejected, unresolved });
    return { runId: meta.runId, status: "succeeded", reportPath, logPath, fixed, rejected, unresolved };
  }
  const failedStep = output.steps.find((s) => s.status === "failed");
  const error = failedStep?.error ?? `pipeline ended with status "${output.status}"`;
  log.append({ type: "pipeline.failed", runId: meta.runId, error });
  return { runId: meta.runId, status: "failed", reportPath, logPath, fixed, rejected, unresolved, error };
}

/** Starts a full end-to-end Night Shift run (detect → fix → gate → verify → report → approval). */
export async function startNightShift(
  config: NightShiftConfig,
  env: NightShiftEnv,
  runId: string = `ns-${randomUUID().slice(0, 8)}`,
): Promise<NightShiftResult> {
  const paths = pipelinePaths(env.stateDir, assertRunId(runId));
  if (existsSync(paths.pipelineMeta)) {
    throw new Error(`Night Shift run "${runId}" already exists. Use resume to continue it.`);
  }
  const release = acquireLock(paths, env.force);
  try {
    const now = env.now ?? (() => new Date());
    const meta: NightShiftPipelineMeta = {
      runId,
      config,
      startedAt: now().toISOString(),
      maxRuntimeMs: env.maxRuntimeMs ?? 8 * 60 * 60 * 1000,
      publishPrs: env.publishPrs ?? false,
      publishIssue: env.publishIssue ?? false,
      resumes: 0,
    };
    writeJsonAtomic(paths.pipelineMeta, meta);
    setLatestRun(env.stateDir, runId);
    return await executePipeline(meta, env, false);
  } finally {
    release();
  }
}

/** Resumes an interrupted end-to-end Night Shift run from its last Omega checkpoint. */
export async function resumeNightShift(runId: string, env: NightShiftEnv): Promise<NightShiftResult> {
  const paths = pipelinePaths(env.stateDir, assertRunId(runId));
  if (!existsSync(paths.pipelineMeta)) {
    throw new Error(`No Night Shift pipeline run "${runId}" in ${env.stateDir}`);
  }
  const release = acquireLock(paths, env.force);
  try {
    const meta = readJson<NightShiftPipelineMeta>(paths.pipelineMeta);
    meta.resumes += 1;
    writeJsonAtomic(paths.pipelineMeta, meta);
    return await executePipeline(meta, env, true);
  } finally {
    release();
  }
}
