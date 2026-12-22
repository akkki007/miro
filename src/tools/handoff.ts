import { existsSync, readFileSync } from "node:fs";
import type { Logger } from "./log.ts";

/** The Night Shift agents, in the order work flows through them. */
export const AGENT_ROLES = ["runner", "triage", "detective", "fixer", "gatekeeper", "verifier", "reporter", "caller"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export interface Handoff {
  from: AgentRole;
  to: AgentRole;
  testId?: string;
  groupId?: string;
  /** What the sender passed on: a run-state file, or a short description of it. */
  artifact: string;
  attempt?: number;
}

export interface HandoffEvent extends Handoff {
  ts: string;
  runId: string;
  type: "agent.handoff";
}

const keyOf = (h: Handoff) => `${h.from}>${h.to}>${h.testId ?? ""}>${h.groupId ?? ""}`;

/** True when work goes back up the chain (a rejection or a failed verification). */
export const isBackward = (from: AgentRole, to: AgentRole): boolean => AGENT_ROLES.indexOf(to) < AGENT_ROLES.indexOf(from);

/** Parses `agent.handoff` events out of a JSONL run log. Skips a torn last line left by a crash. */
export function parseHandoffs(jsonl: string): HandoffEvent[] {
  const out: HandoffEvent[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.includes('"agent.handoff"')) continue;
    try {
      const event = JSON.parse(line) as HandoffEvent;
      if (event.type === "agent.handoff") out.push(event);
    } catch {
      // A line cut short by SIGKILL is not an event.
    }
  }
  return out;
}

export const readHandoffs = (logPath: string): HandoffEvent[] =>
  existsSync(logPath) ? parseHandoffs(readFileSync(logPath, "utf8")) : [];

export interface HandoffLogger {
  /**
   * Logs one hand-off. With `once`, a hand-off already in the log (same from, to, test and group)
   * is not logged again: a resume re-queues work it already handed on, and that is not a new hand-off.
   */
  send(h: Handoff, opts?: { once?: boolean }): void;
}

export function createHandoffLogger(log: Logger, runId: string): HandoffLogger {
  const seen = new Set(readHandoffs(log.path).map(keyOf));
  return {
    send(h, opts = {}) {
      const key = keyOf(h);
      if (opts.once && seen.has(key)) return;
      seen.add(key);
      log.append({ type: "agent.handoff", runId, ...h });
    },
  };
}

/** Tracks which agent holds one test's (or group's) work, and logs each hand-off from it. */
export interface HandoffTrail {
  readonly stage: AgentRole;
  pass(to: AgentRole, artifact: string, opts?: { attempt?: number; once?: boolean }): void;
}

export function createHandoffTrail(
  logger: HandoffLogger,
  subject: { testId?: string; groupId?: string },
  start: AgentRole = "runner",
): HandoffTrail {
  let stage = start;
  return {
    get stage() {
      return stage;
    },
    pass(to, artifact, opts = {}) {
      logger.send(
        { from: stage, to, ...subject, artifact, ...(opts.attempt === undefined ? {} : { attempt: opts.attempt }) },
        { once: opts.once },
      );
      stage = to;
    },
  };
}

export interface LaneStage {
  role: AgentRole;
  /** The artifact that arrived with this stage (absent on the first stage of a lane). */
  artifact?: string;
  ts?: string;
  attempt?: number;
  /** Work was sent back to this role. */
  back?: boolean;
}

export interface HandoffLane {
  testId?: string;
  groupId?: string;
  stages: LaneStage[];
}

/** One lane per test (or group), in the order each first appeared: the stages its work passed through. */
export function handoffLanes(events: HandoffEvent[]): HandoffLane[] {
  const lanes = new Map<string, HandoffLane>();
  for (const e of events) {
    const key = e.groupId ? `g:${e.groupId}` : `t:${e.testId ?? ""}`;
    let lane = lanes.get(key);
    if (!lane) {
      lane = { testId: e.testId, groupId: e.groupId, stages: [] };
      lanes.set(key, lane);
    }
    // A resume can restart work from an earlier role: show where it picked up again.
    if (lane.stages.at(-1)?.role !== e.from) lane.stages.push({ role: e.from });
    lane.stages.push({
      role: e.to,
      artifact: e.artifact,
      ts: e.ts,
      ...(e.attempt === undefined ? {} : { attempt: e.attempt }),
      ...(isBackward(e.from, e.to) ? { back: true } : {}),
    });
  }
  return [...lanes.values()];
}
