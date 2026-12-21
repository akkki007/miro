/**
 * Slack-compatible alerts: when a run's report is written, POST a short summary to
 * NIGHTSHIFT_WEBHOOK_URL. At most one post per run, even across resumes: the attempt
 * is recorded in run state before the request goes out. The URL is a secret: it is
 * never logged, and error messages are scrubbed of it.
 */
import { existsSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";
import { formatCiHours, type ImpactEstimate } from "../tools/impact.ts";
import type { MorningReportInput } from "./morningReport.ts";

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface AlertConfig {
  webhookUrl?: string;
  /** Where people can open a run's report (a URL, or a local path when nothing better is known). */
  reportLink?: (runId: string, localPath: string) => string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}

export interface AlertSummary {
  title: string;
  headline: string;
  /** The estimated saving, already labelled as an estimate. */
  saved?: string;
  problems: string[];
  reportLink: string;
}

export interface AlertState {
  state: "sending" | "sent" | "failed";
  at: string;
  status?: number;
  error?: string;
}

/** Slack wants &, < and > escaped in mrkdwn; test names can contain them. */
export const slackEscape = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const trimSlashes = (s: string): string => {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
};

/**
 * Reads the alert settings from the environment:
 * NIGHTSHIFT_WEBHOOK_URL, and for the report link NIGHTSHIFT_REPORT_BASE_URL
 * (reports served as <base>/<run>.html), else the GitHub Actions run page.
 */
export function alertConfigFromEnv(procEnv: NodeJS.ProcessEnv): AlertConfig {
  const base = procEnv.NIGHTSHIFT_REPORT_BASE_URL?.trim();
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: ghRun } = procEnv;
  const reportLink = (runId: string, localPath: string): string => {
    if (base) return `${trimSlashes(base)}/${encodeURIComponent(runId)}.html`;
    if (server && repo && ghRun) return `${trimSlashes(server)}/${repo}/actions/runs/${ghRun}`;
    return localPath;
  };
  const url = procEnv.NIGHTSHIFT_WEBHOOK_URL?.trim();
  return { ...(url ? { webhookUrl: url } : {}), reportLink };
}

/** Accepts https URLs, and http only on this machine (for local testing). */
export function checkWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NIGHTSHIFT_WEBHOOK_URL is not a valid URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("NIGHTSHIFT_WEBHOOK_URL must use https");
  }
  return url;
}

/** "Estimate: ≈ N fewer red CI builds a month, ≈ T of CI time saved", or nothing before any fix. */
export function savedLine(impact: ImpactEstimate | undefined): string | undefined {
  if (!impact || impact.saved.redBuildsPerMonth <= 0) return undefined;
  const hours = impact.saved.ciHoursPerMonth;
  return `Estimate: ≈ ${Math.round(impact.saved.redBuildsPerMonth)} fewer red CI builds a month${hours === null ? "" : `, ${formatCiHours(hours)} of CI time saved`}`;
}

/** The summary of one hunt (or one shift cycle) for an alert. */
export function runAlertSummary(input: MorningReportInput, reportLink: string): AlertSummary {
  const fixed = input.outcomes.filter((o) => o.status === "fixed");
  const flaky = input.detection.flaky.length;
  const failed = input.outcomes.filter((o) => o.status !== "fixed");
  const problems = [
    ...failed.map((o) => `${o.testId}: ${o.status}${o.retryable ? " (will retry on resume)" : ""}`),
    ...(input.regressions ?? []).map((r) => `${r.testId}: regressed since its fix in ${r.fixedIn}`),
    ...(input.detection.alwaysFailing.length ? [`${input.detection.alwaysFailing.length} test(s) fail on every run (not flaky, left alone)`] : []),
    ...((input.resumesSurvived ?? 0) > 0 ? [`Survived ${input.resumesSurvived} crash resume(s)`] : []),
  ];
  const saved = savedLine(input.impact);
  return {
    title: `Night Shift run ${input.runId}`,
    headline: flaky === 0 ? "No flaky tests found" : `${fixed.length} verified fix${fixed.length === 1 ? "" : "es"} for ${flaky} flaky test${flaky === 1 ? "" : "s"}`,
    ...(saved ? { saved } : {}),
    problems,
    reportLink,
  };
}

const MAX_PROBLEMS = 8;

/** A Slack incoming-webhook body: plain `text` for any client, plus blocks for Slack. */
export function buildAlertPayload(s: AlertSummary): { text: string; blocks: unknown[] } {
  const shown = s.problems.slice(0, MAX_PROBLEMS).map((p) => `• ${slackEscape(p)}`);
  if (s.problems.length > MAX_PROBLEMS) shown.push(`• and ${s.problems.length - MAX_PROBLEMS} more in the report`);
  const lines = [
    `*${slackEscape(s.title)}*: ${slackEscape(s.headline)}`,
    ...(s.saved ? [slackEscape(s.saved)] : []),
    ...(shown.length ? ["*What went wrong*", ...shown] : []),
    `Report: ${slackEscape(s.reportLink)}`,
  ];
  return {
    text: lines.join("\n"),
    blocks: [
      { type: "header", text: { type: "plain_text", text: `${s.title}: ${s.headline}`.slice(0, 150) } },
      ...(s.saved ? [{ type: "section", text: { type: "mrkdwn", text: slackEscape(s.saved) } }] : []),
      ...(shown.length ? [{ type: "section", text: { type: "mrkdwn", text: ["*What went wrong*", ...shown].join("\n") } }] : []),
      { type: "section", text: { type: "mrkdwn", text: `Report: ${slackEscape(s.reportLink)}` } },
    ],
  };
}

const scrub = (msg: string, url: string): string => (url ? msg.replaceAll(url, "<webhook>") : msg);

/**
 * Posts the alert once per run. `statePath` records the attempt before the request is
 * sent, so a crash mid-request and a later resume never post a second time.
 */
export async function sendAlertOnce(opts: {
  statePath: string;
  config: AlertConfig;
  summary: () => AlertSummary;
  log: Logger;
  runId: string;
  now?: () => Date;
}): Promise<AlertState | { state: "skipped"; reason: string }> {
  const now = opts.now ?? (() => new Date());
  const { webhookUrl } = opts.config;
  if (!webhookUrl) return { state: "skipped", reason: "no webhook configured" };
  if (existsSync(opts.statePath)) {
    const earlier = readJson<AlertState>(opts.statePath);
    opts.log.append({ type: "alert.skipped", runId: opts.runId, reason: `already ${earlier.state} at ${earlier.at}` });
    return { state: "skipped", reason: `already ${earlier.state}` };
  }

  let url: URL;
  try {
    url = checkWebhookUrl(webhookUrl);
  } catch (err) {
    const state: AlertState = { state: "failed", at: now().toISOString(), error: (err as Error).message };
    writeJsonAtomic(opts.statePath, state);
    opts.log.append({ type: "alert.failed", runId: opts.runId, error: state.error });
    return state;
  }

  const body = JSON.stringify(buildAlertPayload(opts.summary()));
  writeJsonAtomic(opts.statePath, { state: "sending", at: now().toISOString() } satisfies AlertState);
  const fetchFn: FetchFn = opts.config.fetchFn ?? ((u, init) => fetch(u, init));
  let result: AlertState;
  try {
    const res = await fetchFn(url.href, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(opts.config.timeoutMs ?? 10_000),
    });
    result = res.ok
      ? { state: "sent", at: now().toISOString(), status: res.status }
      : { state: "failed", at: now().toISOString(), status: res.status, error: `webhook answered HTTP ${res.status}` };
  } catch (err) {
    result = { state: "failed", at: now().toISOString(), error: scrub(err instanceof Error ? err.message : String(err), webhookUrl) };
  }
  writeJsonAtomic(opts.statePath, result);
  opts.log.append({ type: result.state === "sent" ? "alert.sent" : "alert.failed", runId: opts.runId, ...(result.status ? { status: result.status } : {}), ...(result.error ? { error: result.error } : {}) });
  return result;
}
