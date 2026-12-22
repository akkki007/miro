import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { pipelinePaths, resumeNightShift, startNightShift } from "../workflow/nightshift.ts";
import { alertConfigFromEnv, buildAlertPayload, checkWebhookUrl, sendAlertOnce, type AlertSummary, type FetchFn } from "./webhook.ts";

const SECRET_URL = "https://hooks.slack.example/services/T000/B000/very-secret-token";

function recorder(respond: (n: number) => { ok: boolean; status: number } | Error = () => ({ ok: true, status: 200 })) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    const r = respond(posts.length);
    if (r instanceof Error) throw r;
    return r;
  };
  return { posts, fetchFn };
}

const summary: AlertSummary = {
  title: "Night Shift run r1",
  headline: "1 verified fix for 2 flaky tests",
  saved: "Estimate: ≈ 40 fewer red CI builds a month",
  problems: ["test/a.test.ts::a <b> & c: unresolved"],
  reportLink: "https://example.test/r1.html",
};

describe("webhook alerts", () => {
  test("reads the URL and report link from the environment", () => {
    expect(alertConfigFromEnv({}).webhookUrl).toBeUndefined();
    expect(alertConfigFromEnv({}).reportLink?.("r1", "reports/r1.html")).toBe("reports/r1.html");
    const gh = alertConfigFromEnv({ NIGHTSHIFT_WEBHOOK_URL: ` ${SECRET_URL} `, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42" });
    expect(gh.webhookUrl).toBe(SECRET_URL);
    expect(gh.reportLink?.("r1", "x")).toBe("https://github.com/o/r/actions/runs/42");
    expect(alertConfigFromEnv({ NIGHTSHIFT_REPORT_BASE_URL: "https://reports.example//" }).reportLink?.("r1", "x")).toBe("https://reports.example/r1.html");
  });

  test("accepts https, and http only on this machine", () => {
    expect(checkWebhookUrl(SECRET_URL).hostname).toBe("hooks.slack.example");
    expect(checkWebhookUrl("http://127.0.0.1:9/x").port).toBe("9");
    expect(() => checkWebhookUrl("http://hooks.example/x")).toThrow("https");
    expect(() => checkWebhookUrl("not a url")).toThrow("not a valid URL");
  });

  test("builds a Slack-compatible body with escaped text and a capped problem list", () => {
    const many = { ...summary, problems: Array.from({ length: 11 }, (_, i) => `problem ${i}`) };
    const payload = buildAlertPayload(many);
    expect(payload.text).toContain("*Night Shift run r1*: 1 verified fix for 2 flaky tests");
    expect(payload.text).toContain("• and 3 more in the report");
    expect(payload.text).toContain("Report: https://example.test/r1.html");
    expect(payload.blocks[0]).toMatchObject({ type: "header" });
    expect(buildAlertPayload(summary).text).toContain("a &lt;b&gt; &amp; c");
  });

  test("posts once; a second call, or a crash mid-request, never posts again; the URL is never logged", async () => {
    const dir = tempDir("ns-alert-");
    const logPath = join(dir, "log.jsonl");
    const log = createLogger(logPath);
    const statePath = join(dir, "alert.json");
    const { posts, fetchFn } = recorder();
    const config = { webhookUrl: SECRET_URL, fetchFn };

    expect(await sendAlertOnce({ statePath, config, summary: () => summary, log, runId: "r1" })).toMatchObject({ state: "sent", status: 200 });
    expect(await sendAlertOnce({ statePath, config, summary: () => summary, log, runId: "r1" })).toMatchObject({ state: "skipped" });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(SECRET_URL);

    // A process that died after recording the attempt may already have posted: never again.
    writeFileSync(statePath, JSON.stringify({ state: "sending", at: "2026-12-22T00:00:00Z" }));
    expect(await sendAlertOnce({ statePath, config, summary: () => summary, log, runId: "r1" })).toMatchObject({ state: "skipped", reason: "already sending" });
    expect(posts).toHaveLength(1);

    // Errors are logged without the URL, even when the error message contains it.
    rmSync(statePath);
    const failing = recorder(() => new Error(`connect ECONNREFUSED ${SECRET_URL}`));
    expect(await sendAlertOnce({ statePath, config: { webhookUrl: SECRET_URL, fetchFn: failing.fetchFn }, summary: () => summary, log, runId: "r2" })).toMatchObject({ state: "failed" });
    rmSync(statePath);
    const rejected = recorder(() => ({ ok: false, status: 404 }));
    expect(await sendAlertOnce({ statePath, config: { webhookUrl: SECRET_URL, fetchFn: rejected.fetchFn }, summary: () => summary, log, runId: "r3" })).toMatchObject({ state: "failed", status: 404 });

    const text = readFileSync(logPath, "utf8") + readFileSync(statePath, "utf8");
    expect(text).not.toContain("very-secret-token");
    expect(text).toContain("<webhook>");
    expect(text).toContain("webhook answered HTTP 404");
  });

  test("without a webhook nothing is posted or recorded", async () => {
    const dir = tempDir("ns-alert-off-");
    const statePath = join(dir, "alert.json");
    expect(await sendAlertOnce({ statePath, config: {}, summary: () => summary, log: createLogger(join(dir, "l.jsonl")), runId: "r1" })).toEqual({ state: "skipped", reason: "no webhook configured" });
    expect(existsSync(statePath)).toBe(false);
  });
});

/** A healthy suite needs no model; any call fails the test. */
const unused: ModelProvider = {
  id: "unused",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model call expected");
  },
};

/** A healthy suite: every test passes, so the hunt needs no model. */
const healthy: RunTestsFn = async (opts) => ({
  results: [{ id: "test/a.test.ts::a", file: "test/a.test.ts", name: "a", status: "passed", durationMs: 2 }],
  reportPath: join(opts.outputDir, "missing.json"),
  exitCode: 0,
});

test("a hunt posts one alert after its report, even when a resume re-runs the workflow", { timeout: 30_000 }, async () => {
  const dir = tempDir("ns-alert-run-");
  const { posts, fetchFn } = recorder();
  const env = {
    stateDir: join(dir, "state"),
    logDir: join(dir, "logs"),
    reportsDir: join(dir, "reports"),
    runTestsFn: healthy,
    fixerBackend: "omega" as const,
    detectiveProvider: unused,
    fixerProvider: unused,
    reviewerProvider: unused,
    alert: { webhookUrl: SECRET_URL, fetchFn, reportLink: (runId: string) => `https://reports.example/${runId}.html` },
  };
  const config = { repoDir: dir, runner: "vitest" as const, reruns: 2, batchSize: 1, verifyRuns: 2, maxFixAttempts: 1, budgetUsd: 1, testTimeoutMs: 10_000 };

  const first = await startNightShift(config, env, "alert-run");
  expect(first.error ?? first.status).toBe("awaiting_approval");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body.text).toContain("*Night Shift run alert-run*: No flaky tests found");
  expect(posts[0]?.body.text).toContain("Report: https://reports.example/alert-run.html");

  // Simulate a crash after the post but before Omega saved the checkpoint: the resume re-runs every step.
  rmSync(pipelinePaths(env.stateDir, "alert-run").pipelineCheckpoint);
  const second = await resumeNightShift("alert-run", env);
  expect(second.status).toBe("awaiting_approval");
  expect(posts).toHaveLength(1);

  const log = readFileSync(join(env.logDir, "alert-run.jsonl"), "utf8");
  expect(log.match(/"type":"alert\.sent"/g)).toHaveLength(1);
  expect(log).toContain('"type":"alert.skipped"');
  expect(log).not.toContain("very-secret-token");

  // The rewritten Morning Report says when the run was resumed.
  expect(readFileSync(join(env.reportsDir, "alert-run.html"), "utf8")).toMatch(/The run was killed and resumed 1 time \(resumed at <time datetime="[^"]+" data-clock>\d\d:\d\d UTC<\/time>\)/);
});
