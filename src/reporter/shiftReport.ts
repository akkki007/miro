import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { History, TestHistoryEntry, TestState } from "../tools/history.ts";
import type { ImpactEstimate } from "../tools/impact.ts";
import type { CycleResult, ShiftMeta } from "../workflow/shift.ts";
import { REPORT_CSS, esc } from "./morningReportHtml.ts";
import { type AlertSummary, savedLine } from "./webhook.ts";

export interface ShiftReportInput {
  meta: ShiftMeta;
  cycles: CycleResult[];
  history: History;
  finishedAt: string;
  reportPath: string;
}

function duration(a: string, b: string): string {
  const mins = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000));
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
}

const time = (iso: string) => iso.slice(11, 16);

/** Tests that went from a verified fix to regressed during this shift. */
export function regressedDuringShift(history: History, startedAt: string): { entry: TestHistoryEntry; at: string; reason: string }[] {
  return Object.values(history.tests).flatMap((entry) => {
    const t = entry.transitions.filter((x) => x.to === "regressed" && x.at >= startedAt).at(-1);
    return t ? [{ entry, at: t.at, reason: t.reason }] : [];
  });
}

const STATE_ORDER: TestState[] = ["regressed", "flaky", "fixed", "healthy"];
const tracked = (h: History) =>
  Object.values(h.tests).sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.testId.localeCompare(b.testId));

function totals(cycles: CycleResult[]) {
  const ran = cycles.filter((c) => c.status !== "skipped");
  return {
    ran: ran.length,
    failed: cycles.filter((c) => c.status === "failed"),
    fixed: cycles.reduce((n, c) => n + c.fixed, 0),
    regressions: cycles.reduce((n, c) => n + c.regressions.length, 0),
    unresolved: cycles.reduce((n, c) => n + c.unresolved + c.rejected, 0),
  };
}

/** The summary of a whole shift for its one alert. `impact` is the latest cycle's estimate, counting every fix of the shift. */
export function shiftAlertSummary(input: Omit<ShiftReportInput, "reportPath">, reportLink: string, impact?: ImpactEstimate): AlertSummary {
  const { meta, cycles, history } = input;
  const t = totals(cycles);
  const problems = [
    ...regressedDuringShift(history, meta.startedAt).map((r) => `${r.entry.testId}: regressed (${r.reason})`),
    ...t.failed.map((c) => `Cycle ${c.cycle} failed: ${c.error ?? "unknown error"}`),
    ...(t.unresolved ? [`${t.unresolved} test(s) left unresolved or rejected`] : []),
    ...(meta.resumes > 0 ? [`Survived ${meta.resumes} crash resume(s)`] : []),
  ];
  const saved = savedLine(impact);
  return {
    title: `Night Shift overnight shift ${meta.shiftId}`,
    headline: `${t.fixed} verified fix${t.fixed === 1 ? "" : "es"}, ${t.regressions} regression${t.regressions === 1 ? "" : "s"} caught in ${t.ran} of ${meta.cycleCount} cycles`,
    ...(saved ? { saved } : {}),
    problems,
    reportLink,
  };
}

export function renderShiftReport(input: ShiftReportInput): string {
  const { meta, cycles, history } = input;
  const t = totals(cycles);
  const regressed = regressedDuringShift(history, meta.startedAt);
  const lines = [
    `# Night Shift overnight shift — \`${meta.shiftId}\``,
    ``,
    `> ${t.ran} of ${meta.cycleCount} cycles ran over ${duration(meta.startedAt, input.finishedAt)} on \`${meta.config.repoDir}\`, one every ${Math.round(meta.intervalMs / 60_000)} min. Nothing was merged.`,
    ``,
    `| | |`,
    `|---|---|`,
    `| Verified fixes (waiting for review) | ${t.fixed} |`,
    `| Regressions caught by the regression watch | ${t.regressions} |`,
    `| Tests left unresolved or rejected | ${t.unresolved} |`,
    `| Failed cycles | ${t.failed.length} |`,
    `| Crash resumes survived | ${meta.resumes} |`,
    ``,
    `## Regressed since last fix (${regressed.length})`,
    ``,
    ...(regressed.length === 0
      ? [`No verified fix stopped holding during this shift.`]
      : regressed.map((r) => `- \`${r.entry.testId}\` at ${time(r.at)} UTC: ${r.reason} Now: **${r.entry.state}**.`)),
    ``,
    `## Test status`,
    ``,
    ...tracked(history).map((e) => `- **${e.state}** \`${e.testId}\` (since ${e.since.slice(0, 16).replace("T", " ")} UTC)`),
    ``,
    `## Cycles`,
    ``,
    `| # | Time (UTC) | Status | Flaky | Fixed | Skipped | Re-checked | Regressions | Report |`,
    `|---|---|---|---|---|---|---|---|---|`,
    ...cycles.map(
      (c) =>
        `| ${c.cycle} | ${time(c.startedAt ?? c.scheduledAt)} | ${c.status} | ${c.flaky} | ${c.fixed} | ${c.skipped} | ${c.rechecked} | ${c.regressions.length} | ${c.status === "skipped" ? "" : `[${c.runId}](${c.runId}.html)`} |`,
    ),
    ``,
  ];
  if (t.failed.length > 0) {
    lines.push(`## What went wrong`, ``, ...t.failed.map((c) => `- Cycle ${c.cycle}: ${c.error ?? "failed"}`), ``);
  }
  lines.push(`---`, `*Shift log:* \`runs/${meta.shiftId}.jsonl\`; each cycle's log: \`runs/<cycle run id>.jsonl\`.`);
  return `${lines.join("\n")}\n`;
}

const stateTag = (s: TestState) => ({ healthy: "fixed", fixed: "fixed", flaky: "warn", regressed: "bad" })[s];
const CYCLE_TAG: Record<CycleResult["status"], string> = { done: "fixed", failed: "bad", skipped: "" };

export function renderShiftReportHtml(input: ShiftReportInput): string {
  const { meta, cycles, history } = input;
  const t = totals(cycles);
  const regressed = regressedDuringShift(history, meta.startedAt);
  const tests = tracked(history);
  const regressedHtml = regressed.length
    ? regressed
        .map((r) => `<div class="fail"><h3>${esc(r.entry.testId)} <span class="tag ${stateTag(r.entry.state)}">now ${esc(r.entry.state)}</span></h3><p>${esc(time(r.at))} UTC · ${esc(r.reason)}</p></div>`)
        .join("")
    : `<div class="empty">No verified fix stopped holding during this shift.</div>`;
  const strip = tests.length
    ? `<div class="flow">${tests.map((e) => `<span class="tag ${stateTag(e.state)}" title="${esc(e.testId)} · since ${esc(e.since)}">${esc(e.state)} · ${esc(e.testId.split("::").pop() ?? e.testId)}</span>`).join("")}</div>`
    : `<div class="empty">No flaky tests have been tracked yet.</div>`;
  const rows = cycles
    .map(
      (c) =>
        `<tr><td>${c.cycle}</td><td>${esc(time(c.startedAt ?? c.scheduledAt))}</td><td><span class="tag ${CYCLE_TAG[c.status]}">${esc(c.status)}</span></td><td>${c.flaky}</td><td>${c.fixed}</td><td>${c.skipped}</td><td>${c.rechecked}</td><td>${c.regressions.length}</td><td>${c.status === "skipped" ? "" : `<a href="${esc(c.runId)}.html">report</a>`}</td></tr>`,
    )
    .join("");
  const wrongHtml = t.failed.length
    ? t.failed.map((c) => `<div class="fail"><h3>Cycle ${c.cycle} <span class="tag bad">failed</span></h3><p>${esc(c.error ?? "failed")}</p></div>`).join("")
    : `<div class="empty">Every cycle that ran finished.</div>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shift report — ${esc(meta.shiftId)}</title>
<style>${REPORT_CSS}
.flow{display:flex;flex-wrap:wrap;gap:4px}a{color:#1d4ed8}</style></head>
<body><main><article class="card">
<div class="hero"><div class="bg"></div><div class="guides"></div>
<div class="top"><span class="brand">miro</span><small>${esc(meta.shiftId)}</small></div>
<div class="hb"><h1>Good morning.<em>Here is the whole overnight shift.</em></h1>
<p class="lede">${t.ran} of ${meta.cycleCount} cycles ran over <b>${esc(duration(meta.startedAt, input.finishedAt))}</b> on <b>${esc(meta.config.repoDir)}</b>, one every ${Math.round(meta.intervalMs / 60_000)} min.</p>
<p class="sub">Nothing was merged. Every fix waits for your review.</p></div></div>

<section><p class="eyebrow">The headline</p><h2>${t.fixed} verified fix${t.fixed === 1 ? "" : "es"}, ${t.regressions} regression${t.regressions === 1 ? "" : "s"} caught</h2>
<div class="stats"><div><div class="n">${t.unresolved}</div><div class="l">tests left unresolved or rejected</div></div><hr>
<div><div class="n">${meta.resumes}</div><div class="l">crash resume${meta.resumes === 1 ? "" : "s"} survived</div><div class="l2">${t.failed.length} failed cycle${t.failed.length === 1 ? "" : "s"}</div></div></div></section>

<section><p class="eyebrow">What went wrong</p><h2>Regressed since last fix (${regressed.length})</h2>
<div class="panel">${regressedHtml}</div>
<div class="panel">${wrongHtml}</div></section>

<section><p class="eyebrow">Every tracked test</p><h2>Test status</h2>
<div class="panel">${strip}</div></section>

<section><p class="eyebrow">Hour by hour</p><h2>Cycles</h2>
<div class="panel"><table><thead><tr><th>#</th><th>Time UTC</th><th>Status</th><th>Flaky</th><th>Fixed</th><th>Skipped</th><th>Re-checked</th><th>Regressions</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>

<footer>Miro · Night Shift. Shift log: <code style="display:inline;padding:2px 6px">runs/${esc(meta.shiftId)}.jsonl</code></footer>
</article></main></body></html>
`;
}

export function writeShiftReport(input: Omit<ShiftReportInput, "reportPath"> & { reportPath: string }): { reportPath: string; htmlPath: string } {
  mkdirSync(dirname(input.reportPath), { recursive: true });
  writeFileSync(input.reportPath, renderShiftReport(input), "utf8");
  const htmlPath = input.reportPath.replace(/\.md$/, "") + ".html";
  writeFileSync(htmlPath, renderShiftReportHtml(input), "utf8");
  return { reportPath: input.reportPath, htmlPath };
}
