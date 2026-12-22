import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { GH } from "../tools/binaries.ts";
import type { Diagnosis } from "../agents/detective.ts";
import type { GateDecision } from "../gatekeeper/gate.ts";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";
import type { VerificationSummary } from "../verifier/verify.ts";

export interface PrEvidence {
  runId: string;
  testId: string;
  branchName: string;
  failureRateBefore: number;
  failuresBefore: number;
  runsBefore: number;
  failingSeeds: number[];
  diagnosis: Diagnosis;
  verification: VerificationSummary;
  gate: GateDecision;
  fixSummary: string;
  /** Other tests this one fix resolved (same failure fingerprint). */
  relatedTestIds?: string[];
}

export interface PrRecord {
  testId: string;
  branchName: string;
  title: string;
  body: string;
  url: string | null;
  number: number | null;
  created: boolean;
  dryRun: boolean;
  createdAt: string;
}

export type GhRunner = (args: string[], cwd: string) => string;

export const defaultGh: GhRunner = (args, cwd) =>
  execFileSync(GH, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const pct = (rate: number) => `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`;

export function formatPrTitle(testId: string, category: string, alsoFixes = 0): string {
  const shortName = testId.split("::").pop() ?? testId;
  const more = alsoFixes > 0 ? ` +${alsoFixes} more` : "";
  return `fix(flaky): ${shortName}${more} (${category})`.slice(0, 100);
}

export function formatPrBody(ev: PrEvidence): string {
  const seeds = ev.failingSeeds.length > 0 ? ev.failingSeeds.join(", ") : "none";
  return [
    `## Night Shift Flaky-Test Fix`,
    ``,
    `> Automated by **miro** (Night Shift). **Awaiting human approval — never auto-merged.**`,
    ``,
    `### Test`,
    `- **Test ID:** \`${ev.testId}\``,
    ...(ev.relatedTestIds?.length
      ? [`- **Also fixes (same root cause):** ${ev.relatedTestIds.map((t) => `\`${t}\``).join(", ")}`]
      : []),
    `- **Run ID:** \`${ev.runId}\``,
    `- **Branch:** \`${ev.branchName}\``,
    ``,
    `### Diagnosis`,
    `- **Category:** \`${ev.diagnosis.category}\``,
    `- **Root cause:** ${ev.diagnosis.rootCause}`,
    `- **Evidence:** ${ev.diagnosis.evidence}`,
    `- **Fix summary:** ${ev.fixSummary || ev.diagnosis.suggestedFix}`,
    ``,
    `### Verification & Gate Evidence`,
    `| Check | Result |`,
    `|---|---|`,
    `| Failure rate before | ${pct(ev.failureRateBefore)} (${ev.failuresBefore}/${ev.runsBefore}) |`,
    `| Shuffled reruns after | **${ev.verification.targetPasses}/${ev.verification.expectedRuns} passed** (0 regressions) |`,
    `| Recorded failing seeds re-tested | \`${seeds}\` |`,
    `| Anti-cheat diff rules | **PASSED** (${ev.gate.changedLines} lines changed across ${ev.gate.filesChanged.length} file(s)) |`,
    `| SonarQube Quality Gate | **${ev.gate.sonar.status}** |`,
    ``,
    `### Files Changed`,
    ...ev.gate.filesChanged.map((f) => `- \`${f}\``),
  ].join("\n");
}

export interface OpenPrOptions {
  evidence: PrEvidence;
  repoDir: string;
  registryPath: string;
  baseBranch?: string;
  dryRun?: boolean;
  ghFn?: GhRunner;
  log?: Logger;
  now?: () => Date;
}

/**
 * Opens a GitHub pull request idempotently.
 * - First checks the local PR registry (survives crashes/resumes).
 * - Then checks GitHub (`gh pr list --head <branch>`) so a rerun never opens a duplicate PR.
 */
export function openIdempotentPr(opts: OpenPrOptions): PrRecord {
  const now = opts.now ?? (() => new Date());
  const dryRun = opts.dryRun ?? true;
  const gh = opts.ghFn ?? defaultGh;
  const registry: Record<string, PrRecord> = existsSync(opts.registryPath)
    ? readJson<Record<string, PrRecord>>(opts.registryPath)
    : {};

  const existingLocal = registry[opts.evidence.branchName];
  if (existingLocal) {
    opts.log?.append({
      type: "pr.reused",
      runId: opts.evidence.runId,
      testId: opts.evidence.testId,
      branchName: opts.evidence.branchName,
      url: existingLocal.url,
    });
    return { ...existingLocal, created: false };
  }

  const title = formatPrTitle(opts.evidence.testId, opts.evidence.diagnosis.category, opts.evidence.relatedTestIds?.length ?? 0);
  const body = formatPrBody(opts.evidence);

  if (dryRun) {
    const record: PrRecord = {
      testId: opts.evidence.testId,
      branchName: opts.evidence.branchName,
      title,
      body,
      url: null,
      number: null,
      created: true,
      dryRun: true,
      createdAt: now().toISOString(),
    };
    registry[opts.evidence.branchName] = record;
    writeJsonAtomic(opts.registryPath, registry);
    opts.log?.append({
      type: "pr.prepared",
      runId: opts.evidence.runId,
      testId: opts.evidence.testId,
      branchName: opts.evidence.branchName,
      dryRun: true,
    });
    return record;
  }

  // Check remote for an already-open PR on this branch before creating.
  const listOut = gh(
    ["pr", "list", "--head", opts.evidence.branchName, "--state", "all", "--json", "url,number"],
    opts.repoDir,
  );
  const existingRemote = JSON.parse(listOut || "[]") as { url: string; number: number }[];
  if (existingRemote.length > 0) {
    const record: PrRecord = {
      testId: opts.evidence.testId,
      branchName: opts.evidence.branchName,
      title,
      body,
      url: existingRemote[0].url,
      number: existingRemote[0].number,
      created: false,
      dryRun: false,
      createdAt: now().toISOString(),
    };
    registry[opts.evidence.branchName] = record;
    writeJsonAtomic(opts.registryPath, registry);
    opts.log?.append({
      type: "pr.reused",
      runId: opts.evidence.runId,
      testId: opts.evidence.testId,
      branchName: opts.evidence.branchName,
      url: record.url,
    });
    return record;
  }

  const createArgs = [
    "pr",
    "create",
    "--head",
    opts.evidence.branchName,
    "--title",
    title,
    "--body",
    body,
    ...(opts.baseBranch ? ["--base", opts.baseBranch] : []),
  ];
  const prUrl = gh(createArgs, opts.repoDir);
  const numMatch = /\/pull\/(\d+)$/.exec(prUrl);
  const record: PrRecord = {
    testId: opts.evidence.testId,
    branchName: opts.evidence.branchName,
    title,
    body,
    url: prUrl,
    number: numMatch ? Number(numMatch[1]) : null,
    created: true,
    dryRun: false,
    createdAt: now().toISOString(),
  };
  registry[opts.evidence.branchName] = record;
  writeJsonAtomic(opts.registryPath, registry);
  opts.log?.append({
    type: "pr.created",
    runId: opts.evidence.runId,
    testId: opts.evidence.testId,
    branchName: opts.evidence.branchName,
    url: record.url,
    number: record.number,
  });
  return record;
}
