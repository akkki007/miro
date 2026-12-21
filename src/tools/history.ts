import { existsSync } from "node:fs";
import type { DetectionSummary } from "../runner/detect.ts";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { TestFixOutcome } from "../reporter/morningReport.ts";

/**
 * Per-test state across runs, kept in runs/history.json (tracked in git as evidence):
 *   healthy   passed every rerun of the latest detection
 *   flaky     fails sometimes; not fixed (yet)
 *   fixed     a verified fix is waiting for review
 *   regressed a verified fix no longer holds (the regression watch re-ran it and it failed)
 */
export type TestState = "healthy" | "flaky" | "fixed" | "regressed";

export interface HistoryTransition {
  at: string;
  runId: string;
  from: TestState | null;
  to: TestState;
  reason: string;
}

export interface StoredFix {
  runId: string;
  branchName: string;
  /** The verified diff, re-applied to fresh code to check the fix still holds. */
  diff: string;
  /** Every test the fix resolved (a fingerprint group). */
  testIds: string[];
}

export interface TestHistoryEntry {
  testId: string;
  state: TestState;
  since: string;
  lastSeen: string;
  failureRate?: number;
  fix?: StoredFix;
  /** The last remediation outcome, so a shift does not retry the same dead end every cycle. */
  lastOutcome?: { runId: string; status: TestFixOutcome["status"]; retryable?: boolean; reason: string };
  transitions: HistoryTransition[];
}

export interface History {
  version: 1;
  updatedAt: string | null;
  /** Runs already applied: applying a run twice (a resume) changes nothing. */
  appliedRuns: string[];
  tests: Record<string, TestHistoryEntry>;
}

export const emptyHistory = (): History => ({ version: 1, updatedAt: null, appliedRuns: [], tests: {} });

export const loadHistory = (path: string): History => (existsSync(path) ? readJson<History>(path) : emptyHistory());

export const saveHistory = (path: string, history: History): void => writeJsonAtomic(path, history);

export interface RunObservation {
  runId: string;
  at: string;
  /** Regressions found before this run's hunt; applied first so a re-fix in the same run shows as a second transition. */
  regressions?: { testId: string; reason: string }[];
  summary: Pick<DetectionSummary, "flaky" | "alwaysFailing" | "testIds"> | null;
  outcomes: TestFixOutcome[];
}

function move(h: History, testId: string, to: TestState, obs: RunObservation, reason: string): TestHistoryEntry {
  const entry = (h.tests[testId] ??= { testId, state: to, since: obs.at, lastSeen: obs.at, transitions: [] });
  const from = entry.transitions.length === 0 ? null : entry.state;
  if (from !== to) {
    entry.transitions.push({ at: obs.at, runId: obs.runId, from, to, reason });
    entry.state = to;
    entry.since = obs.at;
  }
  entry.lastSeen = obs.at;
  return entry;
}

/** Applies one run's results. Idempotent: a run already applied is ignored. Returns whether anything was applied. */
export function applyRun(h: History, obs: RunObservation): boolean {
  if (h.appliedRuns.includes(obs.runId)) return false;

  for (const r of obs.regressions ?? []) {
    const entry = move(h, r.testId, "regressed", obs, r.reason);
    delete entry.lastOutcome; // hunt it again
  }

  if (obs.summary) {
    const flaky = new Map(obs.summary.flaky.map((f) => [f.id, f]));
    const broken = new Set(obs.summary.alwaysFailing.map((f) => f.id));
    for (const f of flaky.values()) {
      const state = h.tests[f.id]?.state;
      // A fix waiting for review, or a regression, stays that way while the test is still flaky in the code.
      const entry = state === "fixed" || state === "regressed" ? move(h, f.id, state, obs, "") : move(h, f.id, "flaky", obs, `failed ${f.failures}/${f.runs} reruns`);
      entry.failureRate = f.failureRate;
    }
    // A tracked test that no longer fails is healthy again (its fix was merged, or the flake went away).
    for (const id of obs.summary.testIds ?? []) {
      const entry = h.tests[id];
      if (!entry || flaky.has(id) || broken.has(id)) continue;
      move(h, id, "healthy", obs, "passed every rerun");
      entry.failureRate = 0;
    }
  }

  for (const o of obs.outcomes) {
    const passed = o.attempts.find((a) => a.status === "passed");
    const entry =
      o.status === "fixed" && passed?.diff
        ? move(h, o.testId, "fixed", obs, o.finalReason)
        : move(h, o.testId, h.tests[o.testId]?.state === "regressed" ? "regressed" : "flaky", obs, o.finalReason);
    if (o.status === "fixed" && passed?.diff) {
      entry.fix = {
        runId: obs.runId,
        branchName: o.pr?.branchName ?? passed.branchName,
        diff: passed.diff,
        testIds: o.group?.members ?? [o.testId],
      };
    }
    entry.lastOutcome = { runId: obs.runId, status: o.status, ...(o.retryable ? { retryable: true } : {}), reason: o.finalReason };
  }

  h.appliedRuns.push(obs.runId);
  h.updatedAt = obs.at;
  return true;
}

/**
 * Tests a shift should not hunt again: a fix is waiting for review, or the last attempt reached a
 * final dead end. Regressed tests and transient failures are hunted again.
 */
export function handledTests(h: History): { testId: string; status: TestFixOutcome["status"]; runId: string }[] {
  return Object.values(h.tests).flatMap((e) => {
    if (e.state === "fixed" && e.fix) return [{ testId: e.testId, status: "fixed" as const, runId: e.fix.runId }];
    const deadEnd = e.lastOutcome && !e.lastOutcome.retryable && e.lastOutcome.status !== "fixed";
    if ((e.state === "flaky" || e.state === "regressed") && e.lastOutcome && deadEnd) {
      return [{ testId: e.testId, status: e.lastOutcome.status, runId: e.lastOutcome.runId }];
    }
    return [];
  });
}

/** One entry per verified fix still waiting for review: what the regression watch re-checks. */
export function fixesToRecheck(h: History): StoredFix[] {
  const byBranch = new Map<string, StoredFix>();
  for (const e of Object.values(h.tests)) {
    if (e.state === "fixed" && e.fix && !byBranch.has(e.fix.branchName)) byBranch.set(e.fix.branchName, e.fix);
  }
  return [...byBranch.values()];
}
