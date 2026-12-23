/**
 * `nightshift call [<run-id>] [--again]`: place the Morning Call for a finished hunt or shift by
 * hand (to try the call out, or to show it). Same once-only rule as the workflow step: a run that
 * was already called is not called again unless `again` moves the old record aside.
 */
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_VOICE, callEnabled, placeCallOnce, type CallConfig, type CallResult } from "../reporter/phoneCall.ts";
import { runBriefing, shiftBriefing, toTwiml } from "../reporter/voiceBriefing.ts";
import { readJson } from "../runner/runState.ts";
import { loadHistory } from "../tools/history.ts";
import { estimateImpact } from "../tools/impact.ts";
import { createLogger } from "../tools/log.ts";
import { runContext } from "../voice/answer.ts";
import { loadRunOutcomes, pipelinePaths, type NightShiftPipelineMeta } from "./nightshift.ts";
import { isShift, loadCycles, loadShiftMeta, shiftImpactEstimate } from "./shift.ts";

export interface CallNowOptions {
  stateDir: string;
  logDir: string;
  call: CallConfig;
  /** Call even if this run was called before (the old call.json is kept, renamed). */
  again?: boolean;
  now?: () => Date;
}

/** The briefing of a finished run: a shift's, or a hunt's. Throws when the run has nothing to report yet. */
export function briefingFor(stateDir: string, logDir: string, runId: string): string {
  if (isShift(stateDir, runId)) {
    const meta = loadShiftMeta(stateDir, runId);
    const historyPath = join(logDir, "history.json");
    return shiftBriefing({ meta, cycles: loadCycles(stateDir, runId), history: loadHistory(historyPath) }, shiftImpactEstimate(stateDir, meta, historyPath));
  }
  const paths = pipelinePaths(stateDir, runId);
  if (!existsSync(paths.pipelineMeta)) throw new Error(`"${runId}" is not a hunt or a shift, so it has no Morning Report to call about`);
  const meta = readJson<NightShiftPipelineMeta>(paths.pipelineMeta);
  const { summary, outcomes } = loadRunOutcomes(stateDir, runId);
  if (!summary) throw new Error(`Run "${runId}" has not finished detection yet; nothing to report`);
  return runBriefing({
    runId,
    startedAt: meta.startedAt,
    finishedAt: summary.finishedAt,
    detection: summary,
    outcomes,
    budget: { budgetUsd: meta.config.budgetUsd, spentUsd: 0, inputTokens: 0, outputTokens: 0, calls: 0 },
    resumesSurvived: meta.resumes,
    awaitingApproval: true,
    impact: estimateImpact({
      flaky: summary.flaky,
      suiteMs: summary.suiteMs,
      ciRunsPerMonth: meta.config.ciRunsPerMonth,
      fixedIds: outcomes.filter((o) => o.status === "fixed").map((o) => o.testId),
    }),
  });
}

export async function callNow(runId: string, opts: CallNowOptions): Promise<CallResult & { briefing?: string }> {
  const { call } = opts;
  if (!callEnabled(call)) {
    throw new Error("The Morning Call is not set up: set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM and NIGHTSHIFT_CALL_TO in .env");
  }
  const now = opts.now ?? (() => new Date());
  const briefing = briefingFor(opts.stateDir, opts.logDir, runId);
  const statePath = join(pipelinePaths(opts.stateDir, runId).dir, "call.json");
  const log = createLogger(join(opts.logDir, `${runId}.jsonl`), now);
  if (opts.again && existsSync(statePath)) {
    const earlier = statePath.replace(/\.json$/, `-${now().toISOString().replace(/[:.]/g, "-")}.json`);
    renameSync(statePath, earlier);
    log.append({ type: "call.again", runId, previous: earlier });
  }
  const result = await placeCallOnce({
    statePath,
    config: call,
    twiml: () => toTwiml(briefing, call.voice ?? DEFAULT_VOICE),
    remotePayload: () => ({ briefing, contextJson: runContext(opts.stateDir, opts.logDir, runId) }),
    log,
    runId,
    now,
  });
  return { ...result, briefing };
}
