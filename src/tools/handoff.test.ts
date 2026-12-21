import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createHandoffLogger, createHandoffTrail, handoffLanes, isBackward, parseHandoffs, readHandoffs } from "./handoff.ts";
import { createLogger } from "./log.ts";

const T = "test/a.test.ts::a";

describe("agent hand-offs", () => {
  test("a trail logs each hand-off from the agent that holds the work", () => {
    const path = join(tempDir("ns-handoff-"), "run.jsonl");
    const trail = createHandoffTrail(createHandoffLogger(createLogger(path), "r1"), { testId: T });
    trail.pass("triage", "summary.json");
    trail.pass("detective", "seeds");
    expect(trail.stage).toBe("detective");

    const events = readHandoffs(path);
    expect(events.map(({ type, runId, from, to, testId, artifact }) => ({ type, runId, from, to, testId, artifact }))).toEqual([
      { type: "agent.handoff", runId: "r1", from: "runner", to: "triage", testId: T, artifact: "summary.json" },
      { type: "agent.handoff", runId: "r1", from: "triage", to: "detective", testId: T, artifact: "seeds" },
    ]);
    expect(events[0]?.ts).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  test("a resumed run does not log a 'once' hand-off again, but does log repeated real work", () => {
    const path = join(tempDir("ns-handoff-"), "run.jsonl");
    const first = createHandoffTrail(createHandoffLogger(createLogger(path), "r1"), { testId: T });
    first.pass("triage", "summary.json", { once: true });
    first.pass("detective", "seeds", { once: true });
    first.pass("fixer", "diagnosis", { once: true });
    first.pass("gatekeeper", "diff", { attempt: 1 });

    // Crash, then resume: a new logger reads what the log already holds.
    const again = createHandoffTrail(createHandoffLogger(createLogger(path), "r1"), { testId: T });
    again.pass("triage", "summary.json", { once: true });
    again.pass("detective", "seeds", { once: true });
    again.pass("fixer", "diagnosis", { once: true });
    again.pass("gatekeeper", "diff", { attempt: 1 });

    expect(readHandoffs(path).map((h) => `${h.from}>${h.to}`)).toEqual([
      "runner>triage",
      "triage>detective",
      "detective>fixer",
      "fixer>gatekeeper",
      "fixer>gatekeeper",
    ]);
  });

  test("parsing skips other events and a line torn by SIGKILL", () => {
    const path = join(tempDir("ns-handoff-"), "run.jsonl");
    const log = createLogger(path);
    log.append({ type: "batch.done", runId: "r1" });
    createHandoffLogger(log, "r1").send({ from: "runner", to: "triage", testId: T, artifact: "s" });
    appendFileSync(path, '{"ts":"x","type":"agent.handoff","runId":"r1","from":"tri');
    expect(parseHandoffs(readFileSync(path, "utf8"))).toHaveLength(1);
    expect(readHandoffs(join(tempDir("ns-handoff-"), "missing.jsonl"))).toEqual([]);
  });

  test("lanes group by test, mark work sent back, and show where a resume picked up", () => {
    const ev = (from: string, to: string, testId = T, attempt?: number) =>
      ({ ts: "2026-12-21T00:00:00Z", runId: "r1", type: "agent.handoff", from, to, testId, artifact: `${from}->${to}`, attempt }) as never;
    const lanes = handoffLanes([
      ev("runner", "triage"),
      ev("runner", "triage", "other"),
      ev("triage", "detective"),
      ev("detective", "fixer"),
      ev("fixer", "gatekeeper", T, 1),
      ev("gatekeeper", "fixer", T, 1),
      ev("fixer", "gatekeeper", T, 2),
      ev("gatekeeper", "verifier", T, 2),
      // crash during verification; the resume restarts the fix loop at the Fixer
      ev("fixer", "gatekeeper", T, 1),
    ]);
    expect(lanes.map((l) => l.testId)).toEqual([T, "other"]);
    expect(lanes[0]?.stages.map((s) => (s.back ? `^${s.role}` : s.role))).toEqual([
      "runner",
      "triage",
      "detective",
      "fixer",
      "gatekeeper",
      "^fixer",
      "gatekeeper",
      "verifier",
      "fixer",
      "gatekeeper",
    ]);
    expect(lanes[0]?.stages[0]?.artifact).toBeUndefined();
    expect(lanes[0]?.stages[5]).toMatchObject({ artifact: "gatekeeper->fixer", attempt: 1, back: true });
    expect(isBackward("verifier", "fixer")).toBe(true);
    expect(isBackward("fixer", "gatekeeper")).toBe(false);
  });
});
