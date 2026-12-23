import { execFileSync } from "node:child_process";
import { trimChar } from "../tools/text.ts";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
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
import { BudgetExceededError, DEFAULT_PRICES, SpendTracker, type TokenPrices } from "../agents/budget.ts";
import { diagnoseFlakyTest, type Diagnosis } from "../agents/detective.ts";
import { branchNameFor, proposeFix } from "../agents/fixer.ts";
import { proposeFixWithTirion } from "../agents/tirionFixer.ts";
import { createEnvModelProvider } from "../agents/provider.ts";
import type { NightShiftConfig } from "../config.ts";
import { evaluateGate } from "../gatekeeper/gate.ts";
import type { SonarGateOptions } from "../gatekeeper/sonarGate.ts";
import { fetchSonarIssues, formatSonarIssues } from "../gatekeeper/sonarIssues.ts";
import {
  approvalSentence,
  writeMorningReport,
  type ApprovalRecord,
  type AttemptOutcome,
  type MorningReportInput,
  type TestFixOutcome,
} from "../reporter/morningReport.ts";
import { defaultGh, openIdempotentPr, type GhRunner } from "../reporter/pr.ts";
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
import { GIT, findTirion } from "../tools/binaries.ts";
import type { FlakinessStat } from "../tools/flakiness.ts";
import { groupFlaky, type FlakyGroup } from "../tools/fingerprint.ts";
import { SOURCE_MARKER } from "../tools/runners.ts";
import { createHandoffLogger, createHandoffTrail, readHandoffs } from "../tools/handoff.ts";
import { estimateImpact } from "../tools/impact.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { type AlertConfig, runAlertSummary, sendAlertOnce } from "../reporter/webhook.ts";
import { callEnabled, DEFAULT_VOICE, placeCallOnce, type CallConfig } from "../reporter/phoneCall.ts";
import { runContext } from "../voice/answer.ts";
import { runBriefing, toTwiml } from "../reporter/voiceBriefing.ts";
import { briefingAudioEnabled, writeBriefingAudioOnce, type Briefing, type BriefingAudioConfig } from "../reporter/briefingAudio.ts";
import { verifyFix } from "../verifier/verify.ts";

export interface NightShiftPipelineMeta {
  runId: string;
  config: NightShiftConfig;
  startedAt: string;
  maxRuntimeMs: number;
  publishPrs: boolean;
  publishIssue: boolean;
  resumes: number;
  /** When each resume started (older runs lack it). */
  resumedAt?: string[];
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
  /**
   * Fixer backend: "tirion" hands edits to Tirion headless; "omega" uses the Omega Fixer agent.
   * Default: NIGHTSHIFT_FIXER, else Tirion when its CLI is installed, else Omega.
   */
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
  /**
   * Tests a long shift already handled in an earlier cycle (fix waiting for review, or a dead end).
   * Triage leaves them out, so no cycle repeats that work; the report lists them.
   */
  alreadyHandled?: HandledTest[];
  /** Fixes an earlier cycle verified that no longer hold (from the shift's regression watch). */
  regressions?: RegressionNote[];
  /** Spend file shared across runs (a shift's cycles), instead of one per run. */
  budgetPath?: string;
  /** Record this run as the latest for `resume` without an id (default true; a shift records itself). */
  setLatest?: boolean;
  /** Token prices for the spend cap (the CLI reads them from NIGHTSHIFT_PRICE_*_PER_M). Default: gpt-5-nano rates. */
  prices?: TokenPrices;
  /** Webhook alert settings (the CLI reads them from NIGHTSHIFT_WEBHOOK_URL). No URL: no alert. */
  alert?: AlertConfig;
  /** Morning Call settings (the CLI reads them from TWILIO_* and NIGHTSHIFT_CALL_TO). Incomplete: no call. */
  call?: CallConfig;
  /** Spoken briefing for the report's player (the CLI reads NIGHTSHIFT_BRIEFING_AUDIO). Off: no audio. */
  briefingAudio?: BriefingAudioConfig;
  /** Post this run's alert and place its call (default true; a shift's cycles leave both to the shift). */
  notify?: boolean;
  force?: boolean;
  now?: () => Date;
}

export interface HandledTest {
  testId: string;
  /** "fixed": a verified fix is waiting for review. Otherwise the last outcome. */
  status: "fixed" | "rejected" | "unresolved";
  runId: string;
}

export interface RegressionNote {
  testId: string;
  /** The run whose verified fix no longer holds. */
  fixedIn: string;
  reason: string;
}

export interface NightShiftResult {
  runId: string;
  /** "rejected": a person rejected the fixes at the approval gate. */
  status: "awaiting_approval" | "succeeded" | "rejected" | "failed";
  reportPath: string;
  logPath: string;
  fixed: number;
  rejected: number;
  unresolved: number;
  error?: string;
}

/**
 * The complete Night Shift Omega workflow:
 *   detect → triage (fingerprint groups) → remediate (Detective + Fixer + Gatekeeper + Verifier + PR, once per group)
 *   → briefing_audio → morning_report → alert → call → human_approval → output
 *
 * Agent roles, each handing its artifact to the next (logged as `agent.handoff` events):
 *   Runner     detection reruns            → summary.json
 *   Triage     groups tests by failure fingerprint, orders groups → groups.json
 *   Detective  read-only root-cause agent  → diagnoses/<n>.json
 *   Fixer      Tirion or the Omega agent   → a diff in an isolated workspace
 *   Gatekeeper anti-cheat rules, reviewer, SonarQube → approved diff, or rejection back to the Fixer
 *   Verifier   shuffled reruns             → verified fix, or failure back to the Fixer
 *   Reporter   PR + outcomes/<n>.json + Morning Report
 *   Caller     phones the owner with a spoken briefing of the report (the Morning Call, optional)
 */
/** The Omega approval step every hunt waits at; a decision is passed under this id. */
const APPROVAL_STEP = "human_approval";

export function nightshiftWorkflow(requireApproval = true): AgentWorkflow {
  const steps = [
    inputStep(),
    toolStep("detect", "run_detect", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("triage", "run_triage", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("remediate", "run_remediation", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("briefing_audio", "write_briefing_audio", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("morning_report", "write_morning_report", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("alert", "send_alert", { arguments: { runId: "{{input.runId}}" } }),
    toolStep("call", "call_owner", { arguments: { runId: "{{input.runId}}" } }),
    ...(requireApproval
      ? [
          approvalStep(APPROVAL_STEP, {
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

export interface FixerChoice {
  backend: "omega" | "tirion";
  reason: string;
  /** Resolved Tirion executable when backend is "tirion". */
  tirionBin?: string;
}

/** Picks the Fixer: an explicit choice, else NIGHTSHIFT_FIXER, else Tirion when installed, else the Omega agent. */
export function resolveFixerBackend(explicit?: "omega" | "tirion", procEnv: NodeJS.ProcessEnv = process.env): FixerChoice {
  const tirionBin = findTirion(procEnv);
  const withBin = (backend: FixerChoice["backend"], reason: string): FixerChoice =>
    backend === "tirion" ? { backend, reason, tirionBin: tirionBin ?? "tirion" } : { backend, reason };
  if (explicit) return withBin(explicit, "chosen with --fixer");
  const fromEnv = procEnv.NIGHTSHIFT_FIXER;
  if (fromEnv === "tirion" || fromEnv === "omega") return withBin(fromEnv, "set by NIGHTSHIFT_FIXER");
  if (tirionBin) return withBin("tirion", "Tirion CLI found");
  return withBin("omega", "Tirion CLI not installed, using the Omega model agent");
}

const AUTH_HELP = "The model provider rejected the API key. Fix OPENAI_API_KEY / OPENROUTER_API_KEY in .env, then run `nightshift resume` to continue.";

/** Masks anything that looks like a credential (API keys, bearer tokens) before text reaches a log. */
export function redactSecrets(text: string): string {
  return text.replaceAll(/\b[spr]k-[\w-]{4,}/g, (m) => `${m.slice(0, 3)}…`).replaceAll(/Bearer\s+\S+/gi, "Bearer …");
}

/** The provider's own reason for a failure, on one line, with credentials masked. */
export function providerReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redactSecrets(msg).replaceAll(/\s+/g, " ").trim().slice(0, 400);
}

function outcomeBase(flakyTest: FlakinessStat, failingSeeds: number[]) {
  return {
    testId: flakyTest.id,
    failureRateBefore: flakyTest.failureRate,
    failuresBefore: flakyTest.failures,
    runsBefore: flakyTest.runs,
    failingSeeds,
  };
}

const slug = (s: string) => trimChar(s.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-").slice(0, 40) || "test";

const testFileOf = (testId: string) => testId.split("::")[0] ?? "";
/** Per-test state files are named by the test's position in summary.flaky, as before grouping existed. */
const indexName = (index: number, testId: string) => `${String(index + 1).padStart(3, "0")}-${slug(testId)}`;

/** Hand-offs for a shared group are logged under its group id; a lone test's under its test id. */
const subjectOf = (g: FlakyGroup) => (g.members.length > 1 ? { groupId: g.groupId, testId: g.lead } : { testId: g.lead });

/** The parts of an outcome one grouped fix shares across all its members. */
type SharedOutcome = Omit<TestFixOutcome, "testId" | "failureRateBefore" | "failuresBefore" | "runsBefore" | "failingSeeds" | "group">;

const sharedOf = (o: TestFixOutcome): SharedOutcome => ({
  status: o.status,
  attempts: o.attempts,
  finalReason: o.finalReason,
  ...(o.diagnosis ? { diagnosis: o.diagnosis } : {}),
  ...(o.pr ? { pr: o.pr } : {}),
  ...(o.retryable === undefined ? {} : { retryable: o.retryable }),
  ...(o.sonarIssues ? { sonarIssues: o.sonarIssues } : {}),
});

function memberOutcome(stat: FlakinessStat, failingSeeds: number[], shared: SharedOutcome, group: FlakyGroup): TestFixOutcome {
  return {
    ...outcomeBase(stat, failingSeeds),
    ...shared,
    ...(group.members.length > 1 ? { group: { groupId: group.groupId, lead: group.lead, members: group.members } } : {}),
  };
}

export interface TriagedGroup extends FlakyGroup {
  openSonarIssues: number;
  maxFailureRate: number;
}

export interface TriageResult {
  createdAt: string;
  /** Why the groups are in this order (also logged). */
  order: string;
  groups: TriagedGroup[];
}

/**
 * Triage: groups flaky tests by failure fingerprint, then orders the groups so code SonarQube already
 * flags is fixed first, then by worst failure rate.
 */
export async function triageFlaky(
  flaky: FlakinessStat[],
  sonar?: SonarGateOptions,
  now: () => Date = () => new Date(),
): Promise<TriageResult> {
  const rate = new Map(flaky.map((f) => [f.id, f.failureRate]));
  const groups: TriagedGroup[] = await Promise.all(
    groupFlaky(flaky).map(async (g) => ({
      ...g,
      openSonarIssues: (await fetchSonarIssues([...new Set(g.members.map(testFileOf))], sonar)).length,
      maxFailureRate: Math.max(...g.members.map((id) => rate.get(id) ?? 0)),
    })),
  );
  groups.sort((a, b) => b.openSonarIssues - a.openSonarIssues || b.maxFailureRate - a.maxFailureRate);
  const withIssues = groups.filter((g) => g.openSonarIssues > 0).length;
  const order =
    withIssues > 0
      ? `${withIssues} group(s) have open SonarQube issues in their test files and go first; the rest by failure rate.`
      : "No open SonarQube issues in these test files (or no SONAR_TOKEN): ordered by failure rate.";
  return { createdAt: now().toISOString(), order, groups };
}

export function pipelinePaths(stateDir: string, runId: string) {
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
    groups: join(base.dir, "groups.json"),
  };
}

/** A run's detection summary and the outcome of every test it remediated. */
export function loadRunOutcomes(stateDir: string, runId: string): { summary: DetectionSummary | null; outcomes: TestFixOutcome[] } {
  const paths = pipelinePaths(stateDir, runId);
  if (!existsSync(paths.summary)) return { summary: null, outcomes: [] };
  const summary = readJson<DetectionSummary>(paths.summary);
  const outcomes = summary.flaky
    .map((f, i) => join(paths.outcomesDir, `${indexName(i, f.id)}.json`))
    .filter((file) => existsSync(file))
    .map((file) => readJson<TestFixOutcome>(file));
  return { summary, outcomes };
}

/** Installed dependencies, build output and caches of every supported stack: not copied into a fix workspace. */
const WORKSPACE_EXCLUDES = new Set([
  ".git", ".nightshift", "node_modules",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  "target", ".gradle",
]);

/**
 * Copies the repo (without installed dependencies or build output) into `targetDir` with a fresh
 * baseline commit, so a diff shows only new edits. A marker file points back at the original, where
 * the test tools are installed (node_modules, a .venv).
 */
export function prepareIsolatedWorkspace(sourceRepoDir: string, targetDir: string): string {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  const source = resolve(sourceRepoDir);
  cpSync(source, targetDir, {
    recursive: true,
    filter: (src) => src === source || !WORKSPACE_EXCLUDES.has(basename(src)),
  });
  writeFileSync(join(targetDir, SOURCE_MARKER), source);
  // Initialize a standalone baseline git repo so `git diff` captures only the Fixer's edits
  // even when `targetDir` lives inside the gitignored `.nightshift/` directory.
  execFileSync(GIT, ["init", "-q"], { cwd: targetDir, stdio: "ignore" });
  execFileSync(GIT, ["add", "-A"], { cwd: targetDir, stdio: "ignore" });
  execFileSync(
    GIT,
    ["-c", "user.name=nightshift", "-c", "user.email=nightshift@local", "commit", "-q", "-m", "baseline"],
    { cwd: targetDir, stdio: "ignore" },
  );
  return targetDir;
}

async function executePipeline(
  meta: NightShiftPipelineMeta,
  env: NightShiftEnv,
  isResume: boolean,
  /** A decision for the human approval gate: the run continues past it (see `approveNightShift`). */
  approval?: ApprovalRecord,
): Promise<NightShiftResult> {
  const now = env.now ?? (() => new Date());
  const paths = pipelinePaths(env.stateDir, meta.runId);
  const logPath = join(env.logDir, `${meta.runId}.jsonl`);
  const log = createLogger(logPath, now);
  const reportPath = join(env.reportsDir, `${meta.runId}.md`);
  const outcomeFileFor = (index: number, testId: string) => join(paths.outcomesDir, `${indexName(index, testId)}.json`);
  const budget = new SpendTracker({
    path: env.budgetPath ?? paths.budget,
    runId: meta.runId,
    budgetUsd: meta.config.budgetUsd,
    log,
    ...(env.prices ? { prices: env.prices } : {}),
  });
  const prices = env.prices ?? DEFAULT_PRICES;
  log.append({ type: "budget.pricing", runId: meta.runId, inputPerM: prices.inputPerM, outputPerM: prices.outputPerM, source: prices.source });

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

  const handoffs = createHandoffLogger(log, meta.runId);

  const runTriage = tool({
    name: "run_triage",
    description: "Group flaky tests by failure fingerprint and order the groups: open SonarQube issues first, then failure rate.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const reused = existsSync(paths.groups);
      const handledIds = new Set((env.alreadyHandled ?? []).map((h) => h.testId));
      const flakyNow = readJson<DetectionSummary>(paths.summary).flaky;
      const triage = reused
        ? readJson<TriageResult>(paths.groups)
        : await triageFlaky(flakyNow.filter((f) => !handledIds.has(f.id)), env.sonar, now);
      const skipped = flakyNow.filter((f) => handledIds.has(f.id)).map((f) => f.id);
      if (!reused && skipped.length > 0) {
        log.append({ type: "triage.skipped", runId: meta.runId, reason: "handled in an earlier cycle of this shift", testIds: skipped });
      }
      for (const g of triage.groups) {
        createHandoffTrail(handoffs, subjectOf(g)).pass(
          "triage",
          `summary.json: ${g.members.length} test(s), worst failure rate ${(g.maxFailureRate * 100).toFixed(1)}%`,
          { once: true },
        );
      }
      if (!reused) {
        writeJsonAtomic(paths.groups, triage);
        log.append({
          type: "triage.done",
          runId: meta.runId,
          groups: triage.groups.length,
          testsInSharedGroups: triage.groups.filter((g) => g.members.length > 1).reduce((n, g) => n + g.members.length, 0),
          order: triage.order,
          ranking: triage.groups.map((g) => ({
            groupId: g.groupId,
            lead: g.lead,
            members: g.members.length,
            openSonarIssues: g.openSonarIssues,
            maxFailureRate: g.maxFailureRate,
          })),
        });
      }
      return { groupsPath: paths.groups, groups: triage.groups.length, reused };
    },
  });

  interface Member {
    stat: FlakinessStat;
    failingSeeds: number[];
    outcomeFile: string;
    diagFile: string;
  }

  interface RemediationContext {
    knownFlakyIds: string[];
    fixer: FixerChoice;
    detectiveProvider: ModelProvider;
    fixerProvider?: ModelProvider;
    reviewerProvider?: ModelProvider;
    deadlineMs: number;
  }

  /** A rejected key stops the run. The log keeps the provider's own reason (credentials masked). */
  const authRejected = (err: unknown, testId: string): Error => {
    const reason = providerReason(err);
    log.append({ type: "model.auth_rejected", runId: meta.runId, testId, reason });
    return new Error(`${AUTH_HELP} Provider said: ${reason}`);
  };

  /**
   * Diagnoses, fixes, gates and verifies one fingerprint group as a unit: one Detective call on the
   * lead, one fix, one multi-target verification. Writes one outcome file per member.
   */
  const remediateGroup = async (group: TriagedGroup, members: Member[], ctx: RemediationContext): Promise<void> => {
    const lead = members[0]!;
    const existing = existsSync(lead.outcomeFile) ? readJson<TestFixOutcome>(lead.outcomeFile) : null;
    if (existing && !existing.retryable) {
      // Finished before a crash: at most some member files are missing. Rebuild them from the lead; no agent runs again.
      for (const m of members.slice(1)) {
        if (!existsSync(m.outcomeFile)) writeJsonAtomic(m.outcomeFile, memberOutcome(m.stat, m.failingSeeds, sharedOf(existing), group));
      }
      return;
    }

    const ids = members.map((m) => m.stat.id);
    const relatedIds = ids.slice(1);
    const groupSeeds = [...new Set(members.flatMap((m) => m.failingSeeds))];
    const testFiles = [...new Set(ids.map(testFileOf).filter(Boolean))];
    const outcomeName = `outcomes/${basename(lead.outcomeFile)}${members.length > 1 ? ` (+${members.length - 1} more)` : ""}`;
    const trail = createHandoffTrail(handoffs, subjectOf(group), "triage");
    const finish = (shared: SharedOutcome) => {
      for (const m of members) writeJsonAtomic(m.outcomeFile, memberOutcome(m.stat, m.failingSeeds, shared, group));
      if (trail.stage !== "reporter") trail.pass("reporter", `${outcomeName} (${shared.status})`);
    };

    if (now().getTime() >= ctx.deadlineMs) {
      finish({ status: "unresolved", attempts: [], finalReason: "Max runtime limit reached before starting remediation." });
      return;
    }

    trail.pass(
      "detective",
      members.length > 1
        ? `${members.length} tests with one failure fingerprint, ${groupSeeds.length} failing seed(s)`
        : `${groupSeeds.length} failing seed(s) and the sample failure`,
      { once: true },
    );

    // Step 1: Detective (persisted so resume never re-spends tokens)
    let diagnosis: Diagnosis;
    try {
      if (existsSync(lead.diagFile)) {
        diagnosis = readJson<Diagnosis>(lead.diagFile);
      } else {
        const detectiveIssues = await fetchSonarIssues(testFiles, env.sonar);
        diagnosis = await diagnoseFlakyTest({
          runId: meta.runId,
          repoDir: meta.config.repoDir,
          flakyTest: lead.stat,
          failingSeeds: lead.failingSeeds,
          relatedFailures: members.slice(1).map((m) => m.stat),
          sonarContext: formatSonarIssues(detectiveIssues),
          provider: ctx.detectiveProvider,
          budget,
          log,
        });
        writeJsonAtomic(lead.diagFile, diagnosis);
      }
    } catch (err) {
      if (isAuthError(err)) throw authRejected(err, lead.stat.id);
      const msg = err instanceof Error ? err.message : String(err);
      finish({
        status: "unresolved",
        attempts: [],
        finalReason: err instanceof BudgetExceededError ? msg : `Diagnosis failed: ${msg}`,
        // Provider/auth/network failures are transient: a resume must retry them.
        retryable: !(err instanceof BudgetExceededError),
      });
      return;
    }
    trail.pass("fixer", `diagnoses/${basename(lead.diagFile)} (${diagnosis.category})`, { once: true });

    // The one fix may touch every member's test file plus the diagnosed files.
    const allowedFiles = [...new Set([...testFiles, ...diagnosis.filesToEdit].filter(Boolean))];
    const sonarIssues = await fetchSonarIssues(allowedFiles, env.sonar);
    const sonarContext = formatSonarIssues(sonarIssues);
    if (sonarIssues.length > 0) {
      log.append({ type: "sonar.issues", runId: meta.runId, testId: lead.stat.id, count: sonarIssues.length });
    }

    // Step 2: Bounded Fix → Gate → Verify loop
    const attempts: AttemptOutcome[] = [];
    const previousRejectionReasons: string[] = [];
    let result: SharedOutcome | null = null;

    for (let attempt = 1; attempt <= meta.config.maxFixAttempts; attempt++) {
      if (now().getTime() >= ctx.deadlineMs) {
        result = { status: "unresolved", diagnosis, attempts, finalReason: "Max runtime limit reached during fix attempts." };
        break;
      }

      const branchName = branchNameFor(lead.stat.id, attempt);
      const workspaceDir = prepareIsolatedWorkspace(meta.config.repoDir, join(paths.workspacesDir, `${slug(lead.stat.id)}-a${attempt}`));

      try {
        const proposal =
          ctx.fixer.backend === "tirion"
            ? await proposeFixWithTirion({
                runId: meta.runId,
                repoDir: workspaceDir,
                diagnosis,
                attempt,
                allowedFiles: testFiles,
                relatedTestIds: relatedIds,
                previousRejectionReasons,
                log,
                sonarContext,
                getDiffFn: env.getDiffFn,
                execFn: env.tirionExecFn,
                tirionBin: ctx.fixer.tirionBin,
              })
            : await proposeFix({
                runId: meta.runId,
                repoDir: workspaceDir,
                diagnosis,
                attempt,
                allowedFiles: testFiles,
                relatedTestIds: relatedIds,
                previousRejectionReasons,
                provider: ctx.fixerProvider!,
                budget,
                log,
                sonarContext,
                getDiffFn: env.getDiffFn,
              });
        trail.pass("gatekeeper", `diff of ${proposal.filesEdited.join(", ") || "no files"}`, { attempt });

        // Gatekeeper runs first (fast anti-cheat + optional semantic intent review + SonarQube check)
        const gate = await evaluateGate({
          runId: meta.runId,
          testId: lead.stat.id,
          attempt,
          diff: proposal.diff,
          diagnosis,
          diffRules: { maxChangedLines: 40, allowedFiles },
          reviewerProvider: ctx.reviewerProvider,
          budget,
          sonar: env.sonar,
          log,
        });

        if (!gate.passed) {
          const rules = gate.violations.map((v) => v.rule).join(", ");
          trail.pass("fixer", `rejected: ${rules || gate.reasons[0] || "gate failed"}`, { attempt });
          attempts.push({ attempt, branchName, status: "rejected_by_gate", diff: proposal.diff, gate });
          previousRejectionReasons.push(...gate.reasons);
          continue;
        }
        trail.pass("verifier", `approved diff (SonarQube: ${gate.sonar.status})`, { attempt });

        // Verifier runs verifyRuns shuffled reruns (checkpointed on Omega); every member must pass every rerun.
        const verification = await verifyFix({
          runId: meta.runId,
          verifyId: `${slug(lead.stat.id)}-a${attempt}`,
          targetTestId: lead.stat.id,
          targetTestIds: ids,
          repoDir: workspaceDir,
          verifyRuns: meta.config.verifyRuns,
          batchSize: meta.config.batchSize,
          failingSeeds: groupSeeds,
          knownFlakyTestIds: ctx.knownFlakyIds,
          testTimeoutMs: meta.config.testTimeoutMs,
          stateDir: env.stateDir,
          logDir: env.logDir,
          runTestsFn: env.runTestsFn,
          now,
        });

        if (!verification.passed) {
          trail.pass("fixer", `failed verification: ${verification.targetPasses}/${verification.expectedRuns}`, { attempt });
          attempts.push({ attempt, branchName, status: "failed_verification", diff: proposal.diff, gate, verification });
          previousRejectionReasons.push(verification.reason);
          continue;
        }
        trail.pass("reporter", `verified ${verification.targetPasses}/${verification.expectedRuns}: ${outcomeName}`, { attempt });

        // Both Gatekeeper and Verifier passed → open idempotent PR
        const pr = openIdempotentPr({
          evidence: {
            runId: meta.runId,
            testId: lead.stat.id,
            branchName,
            failureRateBefore: lead.stat.failureRate,
            failuresBefore: lead.stat.failures,
            runsBefore: lead.stat.runs,
            failingSeeds: groupSeeds,
            diagnosis,
            verification,
            gate,
            fixSummary: proposal.summary,
            ...(relatedIds.length > 0 ? { relatedTestIds: relatedIds } : {}),
          },
          repoDir: workspaceDir,
          registryPath: paths.prsRegistry,
          dryRun: !meta.publishPrs,
          ghFn: env.ghFn,
          log,
          now,
        });

        attempts.push({ attempt, branchName, status: "passed", diff: proposal.diff, gate, verification });
        result = {
          status: "fixed",
          sonarIssues,
          diagnosis,
          attempts,
          pr,
          finalReason:
            `Verified ${verification.targetPasses}/${verification.expectedRuns} and passed Gatekeeper.` +
            (members.length > 1 ? ` One fix resolved ${members.length} tests.` : ""),
        };
        break;
      } catch (err) {
        if (isAuthError(err)) throw authRejected(err, lead.stat.id);
        const msg = err instanceof Error ? err.message : String(err);
        attempts.push({ attempt, branchName, status: "error", error: msg });
        if (err instanceof BudgetExceededError) {
          result = { status: "unresolved", diagnosis, attempts, finalReason: msg };
          break;
        }
        previousRejectionReasons.push(msg);
        // An error mid-attempt sends the work back to the Fixer for the next attempt.
        if (trail.stage !== "fixer") trail.pass("fixer", `error: ${msg.slice(0, 160)}`, { attempt });
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }

    if (!result) {
      const allGateRejected = attempts.length > 0 && attempts.every((a) => a.status === "rejected_by_gate");
      result = {
        status: allGateRejected ? "rejected" : "unresolved",
        retryable: attempts.length > 0 && attempts.every((a) => a.status === "error"),
        sonarIssues,
        diagnosis,
        attempts,
        finalReason: previousRejectionReasons.at(-1) ?? `Exhausted ${meta.config.maxFixAttempts} fix attempt(s).`,
      };
    }
    finish(result);
  };

  const runRemediation = tool({
    name: "run_remediation",
    description: "Diagnose, fix, gate-check, verify, and open idempotent PRs for each fingerprint group of flaky tests.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const summary = readJson<DetectionSummary>(paths.summary);
      const triage = readJson<TriageResult>(paths.groups);
      const detectiveProvider = env.detectiveProvider ?? createEnvModelProvider("reviewer");
      const fixer = resolveFixerBackend(env.fixerBackend);
      log.append({ type: "fixer.backend", runId: meta.runId, backend: fixer.backend, reason: fixer.reason });
      const ctx: RemediationContext = {
        knownFlakyIds: summary.flaky.map((f) => f.id),
        fixer,
        detectiveProvider,
        fixerProvider: fixer.backend === "omega" ? (env.fixerProvider ?? createEnvModelProvider("fixer")) : undefined,
        reviewerProvider: env.reviewerProvider ?? (env.detectiveProvider ? undefined : detectiveProvider),
        deadlineMs: new Date(meta.startedAt).getTime() + meta.maxRuntimeMs,
      };
      const indexOf = new Map(summary.flaky.map((f, i) => [f.id, i]));

      const counts = { fixed: 0, rejected: 0, unresolved: 0 };
      for (const group of triage.groups) {
        const members: Member[] = group.members.flatMap((id) => {
          const i = indexOf.get(id);
          if (i === undefined) return [];
          return [{
            stat: summary.flaky[i]!,
            failingSeeds: summary.failingSeeds[id] ?? [],
            outcomeFile: outcomeFileFor(i, id),
            diagFile: join(paths.diagnosesDir, `${indexName(i, id)}.json`),
          }];
        });
        if (members.length === 0) continue;
        await remediateGroup(group, members, ctx);
        for (const m of members) counts[readJson<TestFixOutcome>(m.outcomeFile).status] += 1;
      }

      return { ...counts, groups: triage.groups.length, outcomesDir: paths.outcomesDir };
    },
  });

  // Reporter, before writing the report: speak the briefing into reports/<run>.mp3 (optional, once per run).
  const briefingAudioTool = tool({
    name: "write_briefing_audio",
    description: "Speak the Morning Call's briefing into an audio file for the Morning Report's player, once per run.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      if (env.notify === false || !briefingAudioEnabled(env.briefingAudio)) return { state: "skipped" };
      const audioFile = `${meta.runId}.mp3`;
      const text = runBriefing(buildReportInput());
      const result = await writeBriefingAudioOnce({ audioPath: join(env.reportsDir, audioFile), text, config: env.briefingAudio, log, runId: meta.runId });
      if (result.state === "made" || result.state === "reused") {
        // A reused file keeps the transcript it was made from.
        const file = join(paths.dir, "briefing.json");
        if (result.state === "made" || !existsSync(file)) writeJsonAtomic(file, { text, audioFile } satisfies Briefing);
      }
      return { state: result.state };
    },
  });

  const writeReportTool = tool({
    name: "write_morning_report",
    description: "Generate the Morning Report Markdown file (and optional GitHub issue).",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const reportInput = buildReportInput();
      const { outcomes } = reportInput;
      const impact = reportInput.impact!;
      log.append({
        type: "impact.estimate",
        runId: meta.runId,
        estimate: true,
        ciRunsPerMonth: impact.ciRunsPerMonth,
        suiteMs: impact.suiteMs,
        pRedBefore: impact.before.pRed,
        pRedAfter: impact.after.pRed,
        redBuildsSavedPerMonth: impact.saved.redBuildsPerMonth,
        ciHoursSavedPerMonth: impact.saved.ciHoursPerMonth,
      });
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

  // Reporter → alert: one Slack-compatible post per run, recorded in alert.json before it is sent.
  const sendAlertTool = tool({
    name: "send_alert",
    description: "Post a short summary of the Morning Report to the configured webhook, at most once per run.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      if (env.notify === false || !env.alert?.webhookUrl) return { state: "skipped" };
      const htmlPath = reportPath.replace(/\.md$/, ".html");
      const link = env.alert.reportLink?.(meta.runId, htmlPath) ?? htmlPath;
      const result = await sendAlertOnce({
        statePath: join(paths.dir, "alert.json"),
        config: env.alert,
        summary: () => runAlertSummary(buildReportInput(), link),
        log,
        runId: meta.runId,
        now,
      });
      return { state: result.state };
    },
  });

  // Reporter → Caller: one Morning Call per run, recorded in call.json before Twilio is asked to dial.
  const callOwnerTool = tool({
    name: "call_owner",
    description: "Phone the owner and read a short spoken briefing of the Morning Report, at most once per run.",
    inputSchema: { runId: "string" },
    annotations: { idempotent: true },
    execute: async ({ runId }: { runId: string }) => {
      if (runId !== meta.runId) throw new Error(`Run id mismatch: ${runId}`);
      const call = env.call;
      if (env.notify === false || !callEnabled(call)) return { state: "skipped" };
      handoffs.send({ from: "reporter", to: "caller", artifact: "spoken briefing of the Morning Report" }, { once: true });
      try {
        const briefing = runBriefing(buildReportInput());
        const result = await placeCallOnce({
          statePath: join(paths.dir, "call.json"),
          config: call,
          twiml: () => toTwiml(briefing, call.voice ?? DEFAULT_VOICE),
          remotePayload: () => ({ briefing, contextJson: runContext(env.stateDir, env.logDir, meta.runId) }),
          log,
          runId: meta.runId,
          now,
        });
        return { state: result.state };
      } catch (err) {
        // The report is written already: a broken call never fails the run.
        log.append({ type: "call.failed", runId: meta.runId, error: err instanceof Error ? err.message : String(err) });
        return { state: "failed" };
      }
    },
  });

  function buildReportInput(): MorningReportInput {
    const detection = readJson<DetectionSummary>(paths.summary);
    // Tests handled in an earlier shift cycle have no outcome in this run.
    const outcomes: TestFixOutcome[] = detection.flaky
      .map((f, i) => outcomeFileFor(i, f.id))
      .filter((file) => existsSync(file))
      .map((file) => readJson<TestFixOutcome>(file));
    const flakyIds = new Set(detection.flaky.map((f) => f.id));
    const alreadyHandled = (env.alreadyHandled ?? []).filter((h) => flakyIds.has(h.testId));

    const reportInput: MorningReportInput = {
      runId: meta.runId,
      startedAt: meta.startedAt,
      finishedAt: now().toISOString(),
      detection,
      outcomes,
      budget: budget.snapshot(),
      resumesSurvived: meta.resumes,
      ...(meta.resumedAt?.length ? { resumedAt: meta.resumedAt } : {}),
      awaitingApproval: !env.skipApprovalPause,
      handoffs: readHandoffs(logPath),
      impact: estimateImpact({
        flaky: detection.flaky,
        suiteMs: detection.suiteMs,
        ciRunsPerMonth: meta.config.ciRunsPerMonth,
        // A fix from an earlier cycle (waiting for review) counts too.
        fixedIds: [
          ...outcomes.filter((o) => o.status === "fixed").map((o) => o.testId),
          ...alreadyHandled.filter((h) => h.status === "fixed").map((h) => h.testId),
        ],
      }),
      ...(alreadyHandled.length > 0 ? { alreadyHandled } : {}),
      ...(env.regressions?.length ? { regressions: env.regressions } : {}),
    };
    const briefing = savedBriefing();
    const approvalFile = join(paths.dir, "approval.json");
    const decided = existsSync(approvalFile) ? readJson<ApprovalRecord>(approvalFile) : undefined;
    return {
      ...reportInput,
      ...(briefing ? { briefing } : {}),
      ...(decided?.state === "done" ? { approval: decided, awaitingApproval: false } : {}),
    };
  }

  /** The briefing the audio step spoke, when its file is still next to the report. */
  function savedBriefing(): Briefing | undefined {
    const file = join(paths.dir, "briefing.json");
    if (!existsSync(file)) return undefined;
    const b = readJson<Briefing>(file);
    return b.audioFile && existsSync(join(env.reportsDir, b.audioFile)) ? b : undefined;
  }

  const tools = new ToolRegistry();
  tools.register(runDetect);
  tools.register(runTriage);
  tools.register(runRemediation);
  tools.register(briefingAudioTool);
  tools.register(writeReportTool);
  tools.register(sendAlertTool);
  tools.register(callOwnerTool);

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

  // The human's decision reaches Omega's approval step through the run metadata.
  const runInput = {
    input: { runId: meta.runId },
    ...(approval
      ? {
          metadata: {
            workflowApprovals: {
              [APPROVAL_STEP]: {
                approved: approval.decision === "approved",
                approvedBy: approval.by,
                ...(approval.reason ? { reason: approval.reason } : {}),
              },
            },
          },
        }
      : {}),
  };

  // If any outcome came from a transient error, resuming from the (post-remediation) checkpoint
  // would skip the retry, so re-enter the workflow instead: detect/remediate are idempotent.
  const hasRetryable =
    existsSync(paths.summary) &&
    readJson<DetectionSummary>(paths.summary).flaky.some((f, i) => {
      const file = outcomeFileFor(i, f.id);
      return existsSync(file) && readJson<TestFixOutcome>(file).retryable === true;
    });

  const output =
    // An approval always continues from the gate: it never re-runs the night's work.
    isResume && (!hasRetryable || approval) && existsSync(paths.pipelineCheckpoint)
      ? await (async () => {
          const saved = readJson<SavedPipelineCheckpoint>(paths.pipelineCheckpoint);
          log.append({
            type: "pipeline.resumed",
            runId: meta.runId,
            checkpointId: saved.checkpoint.id,
            superstep: saved.checkpoint.superstep,
          });
          return runner.resume(workflow, runInput, {
            checkpoint: saved.checkpoint,
            runId: saved.workflowRunId,
          });
        })()
      : await runner.run(workflow, runInput);

  const detection = existsSync(paths.summary) ? readJson<DetectionSummary>(paths.summary) : null;
  const outcomes: TestFixOutcome[] = detection
    ? detection.flaky
        .map((f, i) => outcomeFileFor(i, f.id))
        .filter((file) => existsSync(file))
        .map((file) => readJson<TestFixOutcome>(file))
    : [];

  const fixed = outcomes.filter((o) => o.status === "fixed").length;
  const rejected = outcomes.filter((o) => o.status === "rejected").length;
  const unresolved = outcomes.filter((o) => o.status === "unresolved").length;

  // The decision did not take (the run still waits, or failed after an approval): forget it, so it can be made again.
  const approvalTook = approval && (approval.decision === "rejected" ? output.status !== "waiting" : output.status === "succeeded");
  if (approval && !approvalTook) {
    rmSync(join(paths.dir, "approval.json"), { force: true });
    log.append({ type: "approval.not_applied", runId: meta.runId, decision: approval.decision, runStatus: output.status });
  }
  if (output.status === "waiting") {
    log.append({ type: "pipeline.awaiting_approval", runId: meta.runId, reportPath, fixed, rejected, unresolved });
    return { runId: meta.runId, status: "awaiting_approval", reportPath, logPath, fixed, rejected, unresolved };
  }
  if (approval && approvalTook) {
    // The gate has its answer: record it, say so in the report, and tell each PR. Nothing is merged.
    const decided: ApprovalRecord = { ...approval, state: "done" };
    writeJsonAtomic(join(paths.dir, "approval.json"), decided);
    log.append({ type: "approval.decided", runId: meta.runId, decision: decided.decision, by: decided.by, via: decided.via, ...(decided.reason ? { reason: decided.reason } : {}) });
    writeMorningReport({ input: buildReportInput(), reportPath, repoDir: meta.config.repoDir, publishIssue: false, log });
    if (decided.decision === "approved") commentOnPrs(outcomes, decided, meta.config.repoDir, env.ghFn, log, meta.runId);
    const result = { runId: meta.runId, reportPath, logPath, fixed, rejected, unresolved };
    if (decided.decision === "rejected") return { ...result, status: "rejected" };
    if (output.status === "succeeded") return { ...result, status: "succeeded" };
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
    if (env.setLatest !== false) setLatestRun(env.stateDir, runId);
    return await executePipeline(meta, env, false);
  } finally {
    release();
  }
}

/**
 * After an approval, a short comment on each PR that was really opened (not a dry run): who approved,
 * how and when. Never a merge. A failed comment is logged and does not undo the approval.
 */
export function commentOnPrs(outcomes: TestFixOutcome[], approval: ApprovalRecord, repoDir: string, ghFn: GhRunner | undefined, log: Logger, runId: string): void {
  const prs = outcomes.flatMap((o) => (o.status === "fixed" && o.pr?.number && !o.pr.dryRun ? [o.pr.number] : []));
  const body = `${approvalSentence(approval)} Approved at the Night Shift approval gate. Miro never merges: merging stays with you.`;
  for (const number of new Set(prs)) {
    try {
      (ghFn ?? defaultGh)(["pr", "comment", String(number), "--body", body], repoDir);
      log.append({ type: "approval.pr_commented", runId, pr: number });
    } catch (err) {
      log.append({ type: "approval.pr_comment_failed", runId, pr: number, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export type ApproveOutcome = NightShiftResult | { runId: string; status: "already_decided"; approval: ApprovalRecord };

/**
 * Answers the human approval gate of a hunt that is waiting at it, and lets the run finish.
 * The decision is written to approval.json before the run continues, so it is made once:
 * a second approve (from any channel) reports the first decision instead. Approving never merges.
 */
export async function approveNightShift(
  runId: string,
  env: NightShiftEnv,
  decision: { approved: boolean; by: string; via: ApprovalRecord["via"]; reason?: string },
): Promise<ApproveOutcome> {
  const paths = pipelinePaths(env.stateDir, assertRunId(runId));
  if (!existsSync(paths.pipelineMeta)) throw new Error(`No Night Shift hunt "${runId}" in ${env.stateDir}`);
  const reason = decision.reason?.trim();
  if (!decision.approved && !reason) throw new Error("A rejection needs a reason (--reason \"...\"): it is kept in the report and the log");
  const by = decision.by.trim();
  if (!by) throw new Error("Say who decides (--by <name>)");
  const release = acquireLock(paths, env.force);
  try {
    const approvalFile = join(paths.dir, "approval.json");
    if (existsSync(approvalFile)) return { runId, status: "already_decided", approval: readJson<ApprovalRecord>(approvalFile) };
    const saved = existsSync(paths.pipelineCheckpoint) ? readJson<SavedPipelineCheckpoint>(paths.pipelineCheckpoint) : undefined;
    if (saved?.checkpoint.phase !== "waiting" || !saved.checkpoint.nextNodeIds.includes(APPROVAL_STEP)) {
      throw new Error(`Run "${runId}" is not waiting for approval (finish it first with: nightshift resume ${runId})`);
    }
    const record: ApprovalRecord = {
      decision: decision.approved ? "approved" : "rejected",
      by,
      via: decision.via,
      at: (env.now ?? (() => new Date()))().toISOString(),
      ...(reason ? { reason } : {}),
      state: "deciding",
    };
    writeJsonAtomic(approvalFile, record);
    const meta = readJson<NightShiftPipelineMeta>(paths.pipelineMeta);
    // Not a crash resume: the run continues on purpose, so `resumes` is left alone. No call or alert repeats:
    // those steps finished before the gate, and Omega does not re-run finished steps.
    return await executePipeline(meta, env, true, record);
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
    meta.resumedAt = [...(meta.resumedAt ?? []), (env.now ?? (() => new Date()))().toISOString()];
    writeJsonAtomic(paths.pipelineMeta, meta);
    return await executePipeline(meta, env, true);
  } finally {
    release();
  }
}
