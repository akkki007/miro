import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BudgetState } from "../agents/budget.ts";
import type { Diagnosis } from "../agents/detective.ts";
import type { GateDecision } from "../gatekeeper/gate.ts";
import type { DetectionSummary } from "../runner/detect.ts";
import { handoffLanes, type HandoffEvent } from "../tools/handoff.ts";
import { formatCiHours, type ImpactEstimate } from "../tools/impact.ts";
import type { Logger } from "../tools/log.ts";
import type { VerificationSummary } from "../verifier/verify.ts";
import { renderMorningReportHtml } from "./morningReportHtml.ts";
import type { Briefing } from "./briefingAudio.ts";
import type { GhRunner, PrRecord } from "./pr.ts";

export interface AttemptOutcome {
  attempt: number;
  branchName: string;
  status: "passed" | "rejected_by_gate" | "failed_verification" | "error";
  diff?: string;
  gate?: GateDecision;
  verification?: VerificationSummary;
  error?: string;
}

export interface TestFixOutcome {
  testId: string;
  failureRateBefore: number;
  failuresBefore: number;
  runsBefore: number;
  failingSeeds: number[];
  status: "fixed" | "rejected" | "unresolved";
  diagnosis?: Diagnosis;
  attempts: AttemptOutcome[];
  pr?: PrRecord;
  finalReason: string;
  /** True when the outcome came from a transient error; `resume` retries it instead of skipping. */
  retryable?: boolean;
  /** Open SonarQube issues the agents were shown for the files involved. */
  sonarIssues?: { rule: string; severity: string; file: string; line?: number; message: string }[];
  /** Set when this test shared a failure fingerprint with others and was fixed together with them. */
  group?: { groupId: string; lead: string; members: string[] };
}

export interface MorningReportInput {
  runId: string;
  startedAt: string;
  finishedAt: string;
  detection: DetectionSummary;
  outcomes: TestFixOutcome[];
  budget: BudgetState;
  resumesSurvived?: number;
  /** When each crash resume started. */
  resumedAt?: string[];
  awaitingApproval?: boolean;
  /** `agent.handoff` events from the run log, in order. */
  handoffs?: HandoffEvent[];
  /** Cost of flakiness before and after the verified fixes (an estimate). */
  impact?: ImpactEstimate;
  /** Flaky tests a long shift handled in an earlier cycle, so this run left them alone. */
  alreadyHandled?: { testId: string; status: "fixed" | "rejected" | "unresolved"; runId: string }[];
  /** Verified fixes that no longer hold (a shift's regression watch). */
  regressions?: { testId: string; fixedIn: string; reason: string }[];
  /** The spoken briefing (NIGHTSHIFT_BRIEFING_AUDIO): a player and transcript under the deck. */
  briefing?: Briefing;
  /** The human decision at the Omega approval gate, once one was made. */
  approval?: ApprovalRecord;
}

/** A decision at the Omega human approval gate. Approving never merges anything. */
export interface ApprovalRecord {
  decision: "approved" | "rejected";
  /** Who decided, as they said (recorded, not verified). */
  by: string;
  via: "cli" | "web" | "phone";
  at: string;
  /** Why, required for a rejection. */
  reason?: string;
  /** "deciding" while the run continues; "done" once it has. */
  state: "deciding" | "done";
}

/** "Approved by Kamran by phone at 07:04 UTC." */
export function approvalSentence(a: ApprovalRecord): string {
  const how = a.via === "cli" ? "from the command line" : a.via === "web" ? "in the web app" : "by phone";
  const verb = a.decision === "approved" ? "Approved" : "Rejected";
  return `${verb} by ${a.by} ${how} at ${a.at.slice(11, 16)} UTC${a.reason ? `: ${a.reason}` : ""}.`;
}

const pctRuns = (p: number) => `${Math.round(p * 100)}%`;

/** How a test an earlier shift cycle handled is described. */
export const handledText = (status: "fixed" | "rejected" | "unresolved"): string =>
  status === "fixed" ? "verified fix waiting for review" : `${status} earlier, not retried`;

export interface ImpactFigure {
  value: string;
  label: string;
  detail: string;
}

/** The impact estimate as two headline figures (red builds, CI time), shared by the Markdown and HTML reports. */
export function impactFigures(impact: ImpactEstimate): { builds: ImpactFigure; time: ImpactFigure } {
  const anyFixed = impact.saved.redBuildsPerMonth > 0;
  const builds = Math.round(anyFixed ? impact.saved.redBuildsPerMonth : impact.before.redBuildsPerMonth);
  const hours = anyFixed ? impact.saved.ciHoursPerMonth : impact.before.ciHoursPerMonth;
  return {
    builds: {
      value: `≈ ${builds}`,
      label: anyFixed ? "fewer red CI builds a month" : "red CI builds a month from flaky tests",
      detail: `${pctRuns(impact.before.pRed)} of CI runs go red from flakes${anyFixed ? `, ${pctRuns(impact.after.pRed)} after these fixes` : ""}, at ${impact.ciRunsPerMonth} runs a month`,
    },
    time: {
      value: hours === null ? "Unknown" : formatCiHours(hours),
      label: anyFixed ? "of CI time saved a month" : "of CI time lost to re-runs a month",
      detail: impact.suiteMs === null ? "No suite timings in this run" : `Median suite run ${(impact.suiteMs / 1000).toFixed(1)} s`,
    },
  };
}

const pct = (rate: number) => `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`;

function formatDuration(startedAt: string, finishedAt: string): string {
  const ms = Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime());
  const totalSec = Math.round(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export interface GroupedRootCause {
  groupId: string;
  status: TestFixOutcome["status"];
  category?: string;
  members: string[];
  finalReason: string;
}

/** Fingerprint groups of 2+ tests that were handled with one diagnosis and one fix. */
export function groupedRootCauses(outcomes: TestFixOutcome[]): GroupedRootCause[] {
  const byGroup = new Map<string, GroupedRootCause>();
  for (const o of outcomes) {
    if (!o.group || byGroup.has(o.group.groupId)) continue;
    byGroup.set(o.group.groupId, {
      groupId: o.group.groupId,
      status: o.status,
      category: o.diagnosis?.category,
      members: o.group.members,
      finalReason: o.finalReason,
    });
  }
  return [...byGroup.values()];
}

/** "1 fix resolved 2 tests", or what happened instead. */
export function groupHeadline(g: GroupedRootCause): string {
  if (g.status === "fixed") return `1 fix resolved ${g.members.length} tests`;
  return `${g.members.length} tests share one root cause, ${g.status}`;
}

/**
 * Renders the Morning Report in clean, scannable Markdown designed for an
 * engineer waking up to review overnight agent work.
 */
export function renderMorningReport(input: MorningReportInput): string {
  const fixed = input.outcomes.filter((o) => o.status === "fixed");
  const rejected = input.outcomes.filter((o) => o.status === "rejected");
  const unresolved = input.outcomes.filter((o) => o.status === "unresolved");

  const cheatRejections = input.outcomes.flatMap((o) =>
    o.attempts
      .filter((a) => a.status === "rejected_by_gate" && a.gate)
      .map((a) => ({
        testId: o.testId,
        attempt: a.attempt,
        rules: a.gate!.violations.map((v) => v.rule),
        reasons: a.gate!.reasons,
        recoveredLater: o.status === "fixed",
      })),
  );

  const lines: string[] = [
    `# Night Shift Morning Report — \`${input.runId}\``,
    ``,
    `> Generated by **miro** (Night Shift flaky-test hunter on Omega).`,
    input.approval
      ? `> **Status:** ${approvalSentence(input.approval)} **0 PRs auto-merged**; merging stays with you.`
      : input.awaitingApproval !== false
        ? `> **Status:** Paused at human approval gate — **0 PRs auto-merged**.`
        : `> **Status:** Completed.`,
    ``,
    `## Executive Summary`,
    ``,
    `| Metric | Value |`,
    `|---|---|`,
    `| Repository | \`${input.detection.repoDir}\` |`,
    `| Duration | ${formatDuration(input.startedAt, input.finishedAt)} |`,
    `| Detection reruns | ${input.detection.totalRuns} (${input.detection.testsSeen} tests observed) |`,
    `| Flaky tests detected | ${input.detection.flaky.length} |`,
    ...(input.alreadyHandled?.length ? [`| Handled in an earlier cycle (left alone) | ${input.alreadyHandled.length} |`] : []),
    `| Fixed & verified | **${fixed.length}** |`,
    `| Rejected by Gatekeeper | ${rejected.length} (${cheatRejections.length} cheat attempt(s) blocked total) |`,
    `| Unresolved | ${unresolved.length} |`,
    `| Spend / Budget | $${input.budget.spentUsd.toFixed(4)} / $${input.budget.budgetUsd.toFixed(2)} (${input.budget.calls} model calls) |`,
    `| Crash-resumes survived | ${input.resumesSurvived ?? 0} |`,
    ...(input.impact && input.detection.flaky.length > 0
      ? (() => {
          const { builds, time } = impactFigures(input.impact);
          return [
            `| Red CI builds (estimate) | ${builds.value} ${builds.label} (${builds.detail}) |`,
            `| CI time (estimate) | ${time.value} ${time.label} (${time.detail}) |`,
          ];
        })()
      : []),
    ``,
    ...(input.impact && input.detection.flaky.length > 0 ? [`> ${input.impact.assumptions}`, ``] : []),
  ];

  lines.push(`## Fixed & Ready for Human Approval (${fixed.length})`, ``);
  if (fixed.length === 0) {
    lines.push(`No fixes were ready for approval in this run.`, ``);
  } else {
    lines.push(`| Test | Category | Before | After | Gate | PR / Branch |`);
    lines.push(`|---|---|---|---|---|---|`);
    for (const o of fixed) {
      const passingAttempt = o.attempts.find((a) => a.status === "passed");
      const verify = passingAttempt?.verification;
      const afterText = verify ? `${verify.targetPasses}/${verify.expectedRuns} pass` : "verified";
      const gateText = passingAttempt?.gate ? `PASS (Sonar: ${passingAttempt.gate.sonar.status})` : "PASS";
      const prRef = o.pr?.url
        ? `[PR #${o.pr.number ?? ""}](${o.pr.url})`
        : `\`${o.pr?.branchName ?? passingAttempt?.branchName ?? "branch"}\``;
      lines.push(
        `| \`${o.testId}\` | \`${o.diagnosis?.category ?? "unknown"}\` | ${pct(o.failureRateBefore)} (${o.failuresBefore}/${o.runsBefore}) | **${afterText}** | ${gateText} | ${prRef} |`,
      );
    }
    lines.push(``);
  }

  const grouped = groupedRootCauses(input.outcomes);
  if (grouped.length > 0) {
    lines.push(`## Grouped Root Causes (${grouped.length})`, ``);
    for (const g of grouped) {
      const cat = g.category ? ` (\`${g.category}\`)` : "";
      const why = g.status === "fixed" ? "" : ` — ${g.finalReason}`;
      lines.push(`- **${groupHeadline(g)}**${cat}: ${g.members.map((m) => `\`${m}\``).join(", ")}${why}`);
    }
    lines.push(``);
  }

  lines.push(`## Anti-Cheat Gatekeeper Blocks (${cheatRejections.length})`, ``);
  if (cheatRejections.length === 0) {
    lines.push(`No cheat fixes were attempted in this run.`, ``);
  } else {
    lines.push(`| Test | Attempt | Blocked Rules | Recovered on Retry? |`);
    lines.push(`|---|---|---|---|`);
    for (const c of cheatRejections) {
      lines.push(
        `| \`${c.testId}\` | #${c.attempt} | ${c.rules.map((r) => `\`${r}\``).join(", ")} | ${c.recoveredLater ? "Yes" : "No"} |`,
      );
    }
    lines.push(``);
  }

  const needsAttention = [...rejected, ...unresolved];
  lines.push(`## Rejected & Unresolved Tests (${needsAttention.length})`, ``);
  if (needsAttention.length === 0) {
    lines.push(`All detected flaky tests were cleanly resolved.`, ``);
  } else {
    for (const o of needsAttention) {
      lines.push(`### \`${o.testId}\` (${o.status})`);
      lines.push(`- **Observed:** ${pct(o.failureRateBefore)} (${o.failuresBefore}/${o.runsBefore})`);
      lines.push(`- **Failing seeds:** \`${o.failingSeeds.join(", ") || "none"}\``);
      if (o.diagnosis) {
        lines.push(`- **Diagnosis (\`${o.diagnosis.category}\`):** ${o.diagnosis.rootCause}`);
      }
      lines.push(`- **Outcome:** ${o.finalReason}`);
      lines.push(``);
    }
  }

  if (input.regressions?.length) {
    lines.push(`## Regressed Since Last Fix (${input.regressions.length})`, ``);
    for (const r of input.regressions) lines.push(`- \`${r.testId}\` (fixed in \`${r.fixedIn}\`): ${r.reason}`);
    lines.push(``);
  }
  if (input.alreadyHandled?.length) {
    lines.push(`## Handled in an Earlier Cycle (${input.alreadyHandled.length})`, ``);
    for (const h of input.alreadyHandled) lines.push(`- \`${h.testId}\`: ${handledText(h.status)} (\`${h.runId}\`)`);
    lines.push(``);
  }

  const lanes = handoffLanes(input.handoffs ?? []);
  if (lanes.length > 0) {
    lines.push(`## Agent Hand-offs`, ``);
    for (const lane of lanes) {
      const path = lane.stages.map((st) => (st.back ? `↩ ${st.role}` : st.role)).join(" → ");
      const label = `\`${lane.testId ?? lane.groupId ?? "run"}\`${lane.groupId ? ` (group ${lane.groupId})` : ""}`;
      lines.push(`- ${label}: ${path}`);
    }
    lines.push(``);
  }

  lines.push(`---`);
  lines.push(`*Run log:* \`logs/${input.runId}.jsonl\``);
  return `${lines.join("\n")}\n`;
}

export interface PublishReportOptions {
  input: MorningReportInput;
  reportPath: string;
  repoDir?: string;
  publishIssue?: boolean;
  ghFn?: GhRunner;
  log?: Logger;
}

export interface PublishedReport {
  reportPath: string;
  htmlPath: string;
  markdown: string;
  issueUrl: string | null;
}

/**
 * Writes the Morning Report to `reports/<run-id>.md` and optionally opens one
 * idempotent GitHub issue (reusing an existing issue with the same run id).
 */
export function writeMorningReport(opts: PublishReportOptions): PublishedReport {
  const markdown = renderMorningReport(opts.input);
  mkdirSync(dirname(opts.reportPath), { recursive: true });
  writeFileSync(opts.reportPath, markdown, "utf8");
  const htmlPath = opts.reportPath.replace(/\.md$/, "") + ".html";
  writeFileSync(htmlPath, renderMorningReportHtml(opts.input), "utf8");

  let issueUrl: string | null = null;
  if (opts.publishIssue && opts.ghFn && opts.repoDir) {
    const title = `Night Shift Morning Report: ${opts.input.runId}`;
    const existingRaw = opts.ghFn(
      ["issue", "list", "--search", `"${title}" in:title`, "--state", "all", "--json", "url,title"],
      opts.repoDir,
    );
    const existing = (JSON.parse(existingRaw || "[]") as { url: string; title: string }[]).find(
      (i) => i.title === title,
    );
    if (existing) {
      issueUrl = existing.url;
    } else {
      issueUrl = opts.ghFn(["issue", "create", "--title", title, "--body", markdown], opts.repoDir);
    }
  }

  opts.log?.append({
    type: "report.written",
    runId: opts.input.runId,
    reportPath: opts.reportPath,
    issueUrl,
    fixed: opts.input.outcomes.filter((o) => o.status === "fixed").length,
    rejected: opts.input.outcomes.filter((o) => o.status === "rejected").length,
    unresolved: opts.input.outcomes.filter((o) => o.status === "unresolved").length,
  });

  return { reportPath: opts.reportPath, htmlPath, markdown, issueUrl };
}
