import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { approveNightShift, pipelinePaths, type NightShiftEnv } from "./nightshift.ts";
import { waitingHunt } from "./testHelpers.ts";

test("approving answers the Omega gate once, finishes the run without redoing its work, and says so in the report", { timeout: 30_000 }, async () => {
  const { env, detections, log } = await waitingHunt("ns-approve-", "ok");
  const before = detections();

  const result = await approveNightShift("ok", env, { approved: true, by: "Kamran", via: "phone" });
  expect(result.status).toBe("succeeded");
  expect(detections()).toBe(before);
  expect(JSON.parse(readFileSync(join(pipelinePaths(env.stateDir, "ok").dir, "approval.json"), "utf8"))).toEqual({
    decision: "approved",
    by: "Kamran",
    via: "phone",
    at: "2026-12-23T07:04:00.000Z",
    state: "done",
  });
  expect(log()).toContain('"type":"approval.decided","runId":"ok","decision":"approved","by":"Kamran","via":"phone"');
  const html = readFileSync(join(env.reportsDir, "ok.html"), "utf8");
  expect(html).toContain("Approved by Kamran by phone at 07:04 UTC. Merging stays with you.");
  expect(readFileSync(join(env.reportsDir, "ok.md"), "utf8")).toContain("**Status:** Approved by Kamran by phone at 07:04 UTC.");
  expect(html).not.toMatch(/gh pr merge|git merge/);

  // A second decision, from any channel, reports the first one.
  expect(await approveNightShift("ok", env, { approved: false, by: "Someone", via: "web", reason: "no" })).toMatchObject({
    status: "already_decided",
    approval: { decision: "approved", by: "Kamran" },
  });
  expect(meta(env, "ok").resumes).toBe(0);
});

test("rejecting needs a reason, ends the run as rejected, and is recorded", { timeout: 30_000 }, async () => {
  const { env, log } = await waitingHunt("ns-reject-", "no");
  await expect(approveNightShift("no", env, { approved: false, by: "Kamran", via: "cli" })).rejects.toThrow("A rejection needs a reason");
  expect(existsSync(join(pipelinePaths(env.stateDir, "no").dir, "approval.json"))).toBe(false);

  const result = await approveNightShift("no", env, { approved: false, by: "Kamran", via: "cli", reason: "The cart fix hides a race" });
  expect(result.status).toBe("rejected");
  expect(log()).toContain('"decision":"rejected"');
  expect(readFileSync(join(env.reportsDir, "no.html"), "utf8")).toContain("Rejected by Kamran from the command line at 07:04 UTC: The cart fix hides a race.");
});

test("only a run waiting at the gate can be approved", { timeout: 30_000 }, async () => {
  const { env } = await waitingHunt("ns-approve-twice-", "done");
  await approveNightShift("done", env, { approved: true, by: "a", via: "cli" });
  // The record is gone, but the run has finished: it no longer waits.
  const { rmSync } = await import("node:fs");
  rmSync(join(pipelinePaths(env.stateDir, "done").dir, "approval.json"));
  await expect(approveNightShift("done", env, { approved: true, by: "a", via: "cli" })).rejects.toThrow('Run "done" is not waiting for approval');
  await expect(approveNightShift("missing", env, { approved: true, by: "a", via: "cli" })).rejects.toThrow('No Night Shift hunt "missing"');
  await expect(approveNightShift("done", env, { approved: true, by: "  ", via: "cli" })).rejects.toThrow("Say who decides");
});

function meta(env: NightShiftEnv, runId: string): { resumes: number } {
  return JSON.parse(readFileSync(pipelinePaths(env.stateDir, runId).pipelineMeta, "utf8")) as { resumes: number };
}

test("an approval comments on each opened PR once, skips dry runs, and never merges", async () => {
  const { commentOnPrs } = await import("./nightshift.ts");
  const { createLogger } = await import("../tools/log.ts");
  const dir = tempDir("ns-approve-prs-");
  const logPath = join(dir, "log.jsonl");
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[2] === "9") throw new Error("HTTP 404");
    return "";
  };
  const outcome = (status: string, pr?: object) => ({ testId: "t", status, pr, attempts: [] }) as never;
  commentOnPrs(
    [
      outcome("fixed", { number: 7, dryRun: false }),
      outcome("fixed", { number: 7, dryRun: false }),
      outcome("fixed", { number: 8, dryRun: true }),
      outcome("rejected", { number: 5, dryRun: false }),
      outcome("fixed", { number: 9, dryRun: false }),
    ],
    { decision: "approved", by: "Kamran", via: "phone", at: "2026-12-23T07:04:00Z", state: "done" },
    dir,
    gh,
    createLogger(logPath),
    "r1",
  );
  expect(calls.map((c) => c.slice(0, 3))).toEqual([
    ["pr", "comment", "7"],
    ["pr", "comment", "9"],
  ]);
  expect(calls[0]?.[4]).toBe("Approved by Kamran by phone at 07:04 UTC. Approved at the Night Shift approval gate. Miro never merges: merging stays with you.");
  expect(calls.flat().join(" ")).not.toContain("merge ");
  const log = readFileSync(logPath, "utf8");
  expect(log).toContain('"type":"approval.pr_commented","runId":"r1","pr":7');
  expect(log).toContain('"type":"approval.pr_comment_failed","runId":"r1","pr":9,"error":"HTTP 404"');
});
