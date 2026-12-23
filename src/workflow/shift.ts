import { execFileSync } from "node:child_process";
import { trimChar } from "../tools/text.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import type { NightShiftConfig } from "../config.ts";
import { shiftAlertSummary, writeShiftReport } from "../reporter/shiftReport.ts";
import { sendAlertOnce } from "../reporter/webhook.ts";
import { callEnabled, DEFAULT_VOICE, placeCallOnce } from "../reporter/phoneCall.ts";
import { runContext } from "../voice/answer.ts";
import { shiftBriefing, toTwiml } from "../reporter/voiceBriefing.ts";
import { createHandoffLogger } from "../tools/handoff.ts";
import { briefingAudioEnabled, writeBriefingAudioOnce, type Briefing } from "../reporter/briefingAudio.ts";
import { estimateImpact } from "../tools/impact.ts";
import { acquireLock, assertRunId, readJson, runPaths, setLatestRun, writeJsonAtomic } from "../runner/runState.ts";
import { GIT } from "../tools/binaries.ts";
import { applyRun, fixesToRecheck, handledTests, loadHistory, saveHistory, type StoredFix } from "../tools/history.ts";
import type { KeepAwakeHandle } from "../tools/keepAwake.ts";
import { createLogger, type Logger } from "../tools/log.ts";
import { verifyFix } from "../verifier/verify.ts";
import {
  loadRunOutcomes,
  prepareIsolatedWorkspace,
  resumeNightShift,
  startNightShift,
  type NightShiftEnv,
  type NightShiftResult,
  type RegressionNote,
} from "./nightshift.ts";

/**
 * The long unattended shift: one Omega workflow with a step (and a checkpoint) per cycle.
 * Each cycle, at its scheduled time:
 *   1. Regression watch: re-apply every verified fix still waiting for review to fresh code and re-run
 *      it; a fix that no longer holds marks its tests regressed (so this cycle hunts them again).
 *   2. Re-detect and hunt: a full Night Shift pipeline run, skipping tests an earlier cycle handled.
 *   3. Append to runs/history.json.
 *   4. Sleep until the next cycle.
 */

export interface ShiftMeta {
  shiftId: string;
  config: NightShiftConfig;
  startedAt: string;
  endsAt: string;
  intervalMs: number;
  cycleCount: number;
  publishPrs: boolean;
  resumes: number;
}

export interface CycleResult {
  cycle: number;
  runId: string;
  status: "done" | "skipped" | "failed";
  scheduledAt: string;
  startedAt?: string;
  finishedAt: string;
  flaky: number;
  fixed: number;
  rejected: number;
  unresolved: number;
  /** Tests left alone because an earlier cycle handled them. */
  skipped: number;
  /** Verified fixes re-checked by the regression watch. */
  rechecked: number;
  regressions: RegressionNote[];
  error?: string;
}

export interface ShiftEnv
  extends Omit<NightShiftEnv, "alreadyHandled" | "regressions" | "budgetPath" | "setLatest" | "maxRuntimeMs" | "skipApprovalPause"> {
  /** Default: <logDir>/history.json. */
  historyPath?: string;
  /** Injectable for tests (with `now`): waits until the next cycle. */
  sleep?: (ms: number) => Promise<void>;
  /** Reruns per regression check (default min(verifyRuns, 20)). */
  regressionRuns?: number;
  /** Keeps the machine awake for the shift (the CLI passes `keepAwake` from tools/keepAwake.ts). */
  keepAwake?: () => KeepAwakeHandle;
}

export interface ShiftResult {
  shiftId: string;
  status: "succeeded" | "failed";
  cycles: CycleResult[];
  logPath: string;
  reportPath: string;
  historyPath: string;
  error?: string;
}

interface SavedShiftCheckpoint {
  savedAt: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

/** "45m", "1h", "90s" → milliseconds. */
export function parseInterval(text: string): number {
  const m = /^(\d+(?:\.\d+)?)([smh])$/.exec(text.trim());
  const ms = m ? Number(m[1]) * (UNITS[m[2]!] ?? 0) : Number.NaN;
  if (!Number.isFinite(ms) || ms < 1_000) throw new Error(`--interval must look like 45m, 1h or 90s (at least 1s), got "${text}"`);
  return ms;
}

export const cycleCountFor = (hours: number, intervalMs: number): number => Math.max(1, Math.ceil((hours * 3_600_000) / intervalMs));

const cycleNodeId = (cycle: number) => `cycle-${String(cycle).padStart(5, "0")}`;

export function shiftWorkflow(cycleCount: number): AgentWorkflow {
  const cycles = Array.from({ length: cycleCount }, (_, i) =>
    toolStep(cycleNodeId(i + 1), "run_shift_cycle", { arguments: { shiftId: "{{input.shiftId}}", cycle: i + 1 } }),
  );
  return defineWorkflow({
    id: "nightshift-overnight-shift",
    name: "Night Shift overnight shift",
    steps: [
      inputStep(),
      ...cycles,
      toolStep("shift_briefing_audio", "write_shift_briefing_audio", { arguments: { shiftId: "{{input.shiftId}}" } }),
      toolStep("shift_report", "write_shift_report", { arguments: { shiftId: "{{input.shiftId}}" } }),
      toolStep("shift_alert", "send_shift_alert", { arguments: { shiftId: "{{input.shiftId}}" } }),
      toolStep("shift_call", "call_shift_owner", { arguments: { shiftId: "{{input.shiftId}}" } }),
      outputStep("final", { inputFrom: "nodes.shift_report.content" }),
    ],
  }).workflow;
}

function shiftPaths(stateDir: string, shiftId: string) {
  const base = runPaths(stateDir, shiftId);
  return {
    ...base,
    shift: join(base.dir, "shift.json"),
    shiftCheckpoint: join(base.dir, "shift-checkpoint.json"),
    cyclesDir: join(base.dir, "cycles"),
    budget: join(base.dir, "budget.json"),
    recheckDir: join(base.dir, "recheck"),
  };
}

const cycleFile = (cyclesDir: string, cycle: number) => join(cyclesDir, `${cycleNodeId(cycle)}.json`);

export const isShift = (stateDir: string, runId: string): boolean => existsSync(shiftPaths(stateDir, runId).shift);

/** A shift's saved settings and progress. */
export const loadShiftMeta = (stateDir: string, shiftId: string): ShiftMeta => readJson<ShiftMeta>(shiftPaths(stateDir, shiftId).shift);

/** The cost-of-flakiness estimate from the latest cycle's detection, counting every fix the shift verified. */
export function shiftImpactEstimate(stateDir: string, meta: ShiftMeta, historyPath: string) {
  const last = loadCycles(stateDir, meta.shiftId).filter((c) => c.status === "done").at(-1);
  const summary = last ? loadRunOutcomes(stateDir, last.runId).summary : null;
  if (!summary) return undefined;
  const fixedIds = Object.values(loadHistory(historyPath).tests).filter((e) => e.state === "fixed").map((e) => e.testId);
  return estimateImpact({ flaky: summary.flaky, suiteMs: summary.suiteMs, ciRunsPerMonth: meta.config.ciRunsPerMonth, fixedIds });
}

export function loadCycles(stateDir: string, shiftId: string): CycleResult[] {
  const dir = shiftPaths(stateDir, shiftId).cyclesDir;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => readJson<CycleResult>(join(dir, f)));
}

const slug = (s: string) => trimChar(s.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-").slice(0, 60) || "fix";

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function executeShift(meta: ShiftMeta, env: ShiftEnv, isResume: boolean): Promise<ShiftResult> {
  const now = env.now ?? (() => new Date());
  const sleep = env.sleep ?? realSleep;
  const paths = shiftPaths(env.stateDir, meta.shiftId);
  const logPath = join(env.logDir, `${meta.shiftId}.jsonl`);
  const log: Logger = createLogger(logPath, now);
  const historyPath = env.historyPath ?? join(env.logDir, "history.json");
  const reportPath = join(env.reportsDir, `${meta.shiftId}.md`);
  const endsAt = new Date(meta.endsAt).getTime();
  const regressionRuns = env.regressionRuns ?? Math.min(meta.config.verifyRuns, 20);

  /** Re-applies one waiting fix to fresh code and re-runs it. A fix that no longer holds is a regression. */
  const recheck = async (fix: StoredFix, cycle: number): Promise<RegressionNote[]> => {
    const verifyId = `rv-c${cycle}-${slug(fix.branchName)}`;
    const regressed = (reason: string) => fix.testIds.map((testId) => ({ testId, fixedIn: fix.runId, reason }));
    const workspace = prepareIsolatedWorkspace(meta.config.repoDir, join(paths.recheckDir, verifyId));
    try {
      try {
        execFileSync(GIT, ["apply", "--whitespace=nowarn", "-"], { cwd: workspace, input: fix.diff, stdio: ["pipe", "ignore", "pipe"] });
      } catch {
        log.append({ type: "shift.recheck", runId: meta.shiftId, cycle, branchName: fix.branchName, held: false, reason: "no longer applies" });
        return regressed("The verified fix no longer applies to the current code.");
      }
      const history = loadHistory(historyPath);
      const v = await verifyFix({
        runId: meta.shiftId,
        verifyId,
        targetTestId: fix.testIds[0]!,
        targetTestIds: fix.testIds,
        repoDir: workspace,
        verifyRuns: regressionRuns,
        batchSize: Math.min(meta.config.batchSize, regressionRuns),
        knownFlakyTestIds: Object.keys(history.tests),
        // Judge only the fix's own tests: run every rerun even if an unrelated test fails.
        failFast: false,
        testTimeoutMs: meta.config.testTimeoutMs,
        stateDir: env.stateDir,
        logDir: env.logDir,
        runTestsFn: env.runTestsFn,
        now,
      });
      const held = v.targetFailures === 0 && v.targetPasses >= v.expectedRuns;
      log.append({
        type: "shift.recheck",
        runId: meta.shiftId,
        cycle,
        branchName: fix.branchName,
        testIds: fix.testIds,
        held,
        passes: `${v.targetPasses}/${v.expectedRuns}`,
      });
      return held ? [] : regressed(`Regression watch: the fix passed ${v.targetPasses}/${v.expectedRuns} reruns on fresh code.`);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  };

  const runCycle = tool({
    name: "run_shift_cycle",
    description: "One shift cycle: wait for its time, re-check earlier fixes, re-detect and hunt new flaky tests, update history.",
    inputSchema: { shiftId: "string", cycle: "number" },
    annotations: { idempotent: true },
    execute: async ({ shiftId, cycle }: { shiftId: string; cycle: number }) => {
      if (shiftId !== meta.shiftId) throw new Error(`Shift id mismatch: ${shiftId}`);
      const file = cycleFile(paths.cyclesDir, cycle);
      if (existsSync(file)) {
        const done = readJson<CycleResult>(file);
        return { cycle, status: done.status, fixed: done.fixed, regressions: done.regressions.length, reused: true };
      }

      const runId = `${meta.shiftId}-c${cycle}`;
      const scheduledAt = new Date(meta.startedAt).getTime() + (cycle - 1) * meta.intervalMs;
      const wait = scheduledAt - now().getTime();
      if (wait > 0) {
        log.append({ type: "shift.sleep", runId: meta.shiftId, cycle, until: new Date(scheduledAt).toISOString() });
        await sleep(wait);
      }

      const base = { cycle, runId, scheduledAt: new Date(scheduledAt).toISOString(), flaky: 0, fixed: 0, rejected: 0, unresolved: 0, skipped: 0, rechecked: 0, regressions: [] };
      const startedAt = now();
      if (startedAt.getTime() >= endsAt) {
        const skipped: CycleResult = { ...base, status: "skipped", finishedAt: startedAt.toISOString(), error: "The shift ended before this cycle's time." };
        writeJsonAtomic(file, skipped);
        log.append({ type: "shift.cycle.skipped", runId: meta.shiftId, cycle, reason: skipped.error });
        return { cycle, status: "skipped", fixed: 0, regressions: 0, reused: false };
      }
      log.append({ type: "shift.cycle.start", runId: meta.shiftId, cycle, cycleRunId: runId });

      // 1. Regression watch on every fix still waiting for review.
      const fixes = fixesToRecheck(loadHistory(historyPath));
      const regressions: RegressionNote[] = [];
      let error: string | undefined;
      for (const fix of fixes) {
        try {
          regressions.push(...(await recheck(fix, cycle)));
        } catch (err) {
          error = `Regression check of ${fix.branchName} failed: ${err instanceof Error ? err.message : String(err)}`;
          log.append({ type: "shift.recheck.failed", runId: meta.shiftId, cycle, branchName: fix.branchName, error });
        }
      }

      // 2. Re-detect and hunt (a full, separately resumable pipeline run). A resumed cycle whose
      // results are already in the history does not run it again.
      const regressedIds = new Set(regressions.map((r) => r.testId));
      const alreadyApplied = loadHistory(historyPath).appliedRuns.includes(runId);
      const alreadyHandled = handledTests(loadHistory(historyPath)).filter((h) => !regressedIds.has(h.testId));
      let pipeline: NightShiftResult | undefined;
      if (!alreadyApplied) {
        const pipelineEnv: NightShiftEnv = {
          ...env,
          maxRuntimeMs: Math.max(1, endsAt - startedAt.getTime()),
          skipApprovalPause: true,
          alreadyHandled,
          regressions,
          budgetPath: paths.budget,
          setLatest: false,
          // The shift posts one alert of its own at the end, not one per cycle.
          notify: false,
        };
        try {
          pipeline = existsSync(join(runPaths(env.stateDir, runId).dir, "pipeline.json"))
            ? await resumeNightShift(runId, pipelineEnv)
            : await startNightShift(meta.config, pipelineEnv, runId);
          if (pipeline.status === "failed") error = pipeline.error;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }

      // 3. History (idempotent per run id).
      const { summary, outcomes } = loadRunOutcomes(env.stateDir, runId);
      const history = loadHistory(historyPath);
      if (applyRun(history, { runId, at: now().toISOString(), regressions, summary, outcomes })) saveHistory(historyPath, history);

      const result: CycleResult = {
        ...base,
        status: error ? "failed" : "done",
        startedAt: startedAt.toISOString(),
        finishedAt: now().toISOString(),
        flaky: summary?.flaky.length ?? 0,
        fixed: outcomes.filter((o) => o.status === "fixed").length,
        rejected: outcomes.filter((o) => o.status === "rejected").length,
        unresolved: outcomes.filter((o) => o.status === "unresolved").length,
        skipped: alreadyHandled.filter((h) => summary?.flaky.some((f) => f.id === h.testId)).length,
        rechecked: fixes.length,
        regressions,
        ...(error ? { error } : {}),
      };
      writeJsonAtomic(file, result);
      log.append({
        type: "shift.cycle.done",
        runId: meta.shiftId,
        cycle,
        cycleRunId: runId,
        status: result.status,
        flaky: result.flaky,
        fixed: result.fixed,
        rejected: result.rejected,
        unresolved: result.unresolved,
        skipped: result.skipped,
        rechecked: result.rechecked,
        regressions: regressions.map((r) => r.testId),
        ...(error ? { error } : {}),
      });
      return { cycle, status: result.status, fixed: result.fixed, regressions: regressions.length, reused: false };
    },
  });

  const briefingFile = join(paths.dir, "briefing.json");
  // Before the report: speak the shift's briefing into reports/<shift>.mp3 (optional, once per shift).
  const writeAudio = tool({
    name: "write_shift_briefing_audio",
    description: "Speak the shift's Morning Call briefing into an audio file for the shift report's player, once per shift.",
    inputSchema: { shiftId: "string" },
    annotations: { idempotent: true },
    execute: async ({ shiftId }: { shiftId: string }) => {
      if (shiftId !== meta.shiftId) throw new Error(`Shift id mismatch: ${shiftId}`);
      if (env.notify === false || !briefingAudioEnabled(env.briefingAudio)) return { state: "skipped" };
      const audioFile = `${meta.shiftId}.mp3`;
      const text = shiftBriefing({ meta, cycles: loadCycles(env.stateDir, meta.shiftId), history: loadHistory(historyPath) }, shiftImpact());
      const result = await writeBriefingAudioOnce({ audioPath: join(env.reportsDir, audioFile), text, config: env.briefingAudio, log, runId: meta.shiftId });
      if (result.state === "made" || (result.state === "reused" && !existsSync(briefingFile))) {
        writeJsonAtomic(briefingFile, { text, audioFile } satisfies Briefing);
      }
      return { state: result.state };
    },
  });

  /** The briefing the audio step spoke, when its file is still next to the report. */
  const savedBriefing = (): Briefing | undefined => {
    if (!existsSync(briefingFile)) return undefined;
    const b = readJson<Briefing>(briefingFile);
    return b.audioFile && existsSync(join(env.reportsDir, b.audioFile)) ? b : undefined;
  };

  const writeReport = tool({
    name: "write_shift_report",
    description: "Write the shift report: every cycle, the per-test history, and what regressed or went wrong.",
    inputSchema: { shiftId: "string" },
    annotations: { idempotent: true },
    execute: ({ shiftId }: { shiftId: string }) => {
      if (shiftId !== meta.shiftId) throw new Error(`Shift id mismatch: ${shiftId}`);
      const briefing = savedBriefing();
      const written = writeShiftReport({
        meta,
        cycles: loadCycles(env.stateDir, meta.shiftId),
        history: loadHistory(historyPath),
        finishedAt: now().toISOString(),
        reportPath,
        ...(briefing ? { briefing } : {}),
      });
      log.append({ type: "shift.report.written", runId: meta.shiftId, reportPath: written.reportPath });
      return { reportPath: written.reportPath };
    },
  });

  /** The cost-of-flakiness estimate from the latest cycle's detection, counting every fix the shift verified. */
  const shiftImpact = () => shiftImpactEstimate(env.stateDir, meta, historyPath);

  // One alert for the whole shift, recorded in alert.json before it is sent.
  const sendAlert = tool({
    name: "send_shift_alert",
    description: "Post a short summary of the shift report to the configured webhook, at most once per shift.",
    inputSchema: { shiftId: "string" },
    annotations: { idempotent: true },
    execute: async ({ shiftId }: { shiftId: string }) => {
      if (shiftId !== meta.shiftId) throw new Error(`Shift id mismatch: ${shiftId}`);
      if (env.notify === false || !env.alert?.webhookUrl) return { state: "skipped" };
      const htmlPath = reportPath.replace(/\.md$/, ".html");
      const link = env.alert.reportLink?.(meta.shiftId, htmlPath) ?? htmlPath;
      const result = await sendAlertOnce({
        statePath: join(paths.dir, "alert.json"),
        config: env.alert,
        summary: () =>
          shiftAlertSummary(
            { meta, cycles: loadCycles(env.stateDir, meta.shiftId), history: loadHistory(historyPath), finishedAt: now().toISOString() },
            link,
            shiftImpact(),
          ),
        log,
        runId: meta.shiftId,
        now,
      });
      return { state: result.state };
    },
  });

  // One Morning Call for the whole shift, recorded in call.json before Twilio is asked to dial.
  const callOwner = tool({
    name: "call_shift_owner",
    description: "Phone the owner and read a short spoken briefing of the shift report, at most once per shift.",
    inputSchema: { shiftId: "string" },
    annotations: { idempotent: true },
    execute: async ({ shiftId }: { shiftId: string }) => {
      if (shiftId !== meta.shiftId) throw new Error(`Shift id mismatch: ${shiftId}`);
      const call = env.call;
      if (env.notify === false || !callEnabled(call)) return { state: "skipped" };
      createHandoffLogger(log, meta.shiftId).send({ from: "reporter", to: "caller", artifact: "spoken briefing of the shift report" }, { once: true });
      try {
        const briefing = shiftBriefing({ meta, cycles: loadCycles(env.stateDir, meta.shiftId), history: loadHistory(historyPath) }, shiftImpact());
        const result = await placeCallOnce({
          statePath: join(paths.dir, "call.json"),
          config: call,
          twiml: () => toTwiml(briefing, call.voice ?? DEFAULT_VOICE),
          remotePayload: () => ({ briefing, contextJson: runContext(env.stateDir, env.logDir, meta.shiftId) }),
          log,
          runId: meta.shiftId,
          now,
        });
        return { state: result.state };
      } catch (err) {
        // The report is written already: a broken call never fails the shift.
        log.append({ type: "call.failed", runId: meta.shiftId, error: err instanceof Error ? err.message : String(err) });
        return { state: "failed" };
      }
    },
  });

  const tools = new ToolRegistry();
  tools.register(runCycle);
  tools.register(writeAudio);
  tools.register(writeReport);
  tools.register(sendAlert);
  tools.register(callOwner);

  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    writeJsonAtomic(paths.shiftCheckpoint, {
      savedAt: now().toISOString(),
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
    } satisfies SavedShiftCheckpoint);
    log.append({
      type: "shift.checkpoint.saved",
      runId: meta.shiftId,
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completedNodes: event.checkpoint.completedNodeIds.length,
    });
  };

  const workflow = shiftWorkflow(meta.cycleCount);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    maxSupersteps: meta.cycleCount + 8,
    onEvent,
  });

  let output;
  if (isResume && existsSync(paths.shiftCheckpoint)) {
    const saved = readJson<SavedShiftCheckpoint>(paths.shiftCheckpoint);
    log.append({
      type: "shift.resumed",
      runId: meta.shiftId,
      pid: process.pid,
      checkpointId: saved.checkpoint.id,
      completedCycles: saved.checkpoint.completedNodeIds.filter((id) => id.startsWith("cycle-")).length,
      next: [...saved.checkpoint.nextNodeIds],
    });
    output = await runner.resume(workflow, { input: { shiftId: meta.shiftId } }, { checkpoint: saved.checkpoint, runId: saved.workflowRunId });
  } else {
    if (isResume) log.append({ type: "shift.resumed", runId: meta.shiftId, pid: process.pid, checkpointId: null });
    output = await runner.run(workflow, { input: { shiftId: meta.shiftId } });
  }

  const cycles = loadCycles(env.stateDir, meta.shiftId);
  if (output.status === "succeeded") {
    log.append({ type: "shift.done", runId: meta.shiftId, cycles: cycles.length, reportPath });
    return { shiftId: meta.shiftId, status: "succeeded", cycles, logPath, reportPath, historyPath };
  }
  const failedStep = output.steps.find((s) => s.status === "failed");
  const error = failedStep?.error ?? `shift ended with status "${output.status}"`;
  log.append({ type: "shift.failed", runId: meta.shiftId, error });
  return { shiftId: meta.shiftId, status: "failed", cycles, logPath, reportPath, historyPath, error };
}

/** Starts an overnight shift: `hours` long, one cycle every `intervalMs`. */
export async function startShift(
  config: NightShiftConfig,
  opts: { hours: number; intervalMs: number },
  env: ShiftEnv,
  shiftId = `shift-${randomUUID().slice(0, 8)}`,
): Promise<ShiftResult> {
  // Cycle run ids ("<shift>-c<n>") must stay valid run ids too.
  if (assertRunId(shiftId).length > 54) throw new Error(`Shift id "${shiftId}" is too long (max 54 characters).`);
  if (!(opts.hours > 0)) throw new Error("--hours must be a positive number");
  const paths = shiftPaths(env.stateDir, shiftId);
  if (existsSync(paths.shift)) throw new Error(`Shift "${shiftId}" already exists. Use resume to continue it.`);
  const release = acquireLock(paths, env.force);
  try {
    const startedAt = (env.now ?? (() => new Date()))();
    const meta: ShiftMeta = {
      shiftId,
      config,
      startedAt: startedAt.toISOString(),
      endsAt: new Date(startedAt.getTime() + opts.hours * 3_600_000).toISOString(),
      intervalMs: opts.intervalMs,
      cycleCount: cycleCountFor(opts.hours, opts.intervalMs),
      publishPrs: env.publishPrs ?? false,
      resumes: 0,
    };
    writeJsonAtomic(paths.shift, meta);
    setLatestRun(env.stateDir, shiftId);
    createLogger(join(env.logDir, `${shiftId}.jsonl`), env.now).append({
      type: "shift.start",
      runId: shiftId,
      pid: process.pid,
      hours: opts.hours,
      intervalMs: opts.intervalMs,
      cycles: meta.cycleCount,
      endsAt: meta.endsAt,
      repoDir: config.repoDir,
      budgetUsd: config.budgetUsd,
    });
    return await withKeepAwake(env, shiftId, () => executeShift(meta, { ...env, publishPrs: meta.publishPrs }, false));
  } finally {
    release();
  }
}

/** Runs the shift with the machine kept awake (when asked), and lets it sleep again afterwards. */
async function withKeepAwake<T>(env: ShiftEnv, shiftId: string, run: () => Promise<T>): Promise<T> {
  const awake = env.keepAwake?.();
  if (awake) {
    createLogger(join(env.logDir, `${shiftId}.jsonl`), env.now).append({ type: "shift.keep_awake", runId: shiftId, active: awake.active, method: awake.method });
  }
  try {
    return await run();
  } finally {
    awake?.stop();
  }
}

/** Continues a shift after a crash, from its last per-cycle checkpoint. Finished cycles are never re-run. */
export async function resumeShift(shiftId: string, env: ShiftEnv): Promise<ShiftResult> {
  const paths = shiftPaths(env.stateDir, assertRunId(shiftId));
  if (!existsSync(paths.shift)) throw new Error(`No shift "${shiftId}" in ${env.stateDir}`);
  const release = acquireLock(paths, env.force);
  try {
    const meta = readJson<ShiftMeta>(paths.shift);
    meta.resumes += 1;
    writeJsonAtomic(paths.shift, meta);
    return await withKeepAwake(env, meta.shiftId, () => executeShift(meta, { ...env, publishPrs: meta.publishPrs }, true));
  } finally {
    release();
  }
}
