import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { History, TestHistoryEntry, TestState } from "../tools/history.ts";
import type { ImpactEstimate } from "../tools/impact.ts";
import type { CycleResult, ShiftMeta } from "../workflow/shift.ts";
import { clockTag, duration, esc, figures, plural, repoTag, reportPage, sections, splitTestId, testLabel, type SectionParts } from "./reportTheme.ts";
import { type AlertSummary, savedLine } from "./webhook.ts";

export interface ShiftReportInput {
  meta: ShiftMeta;
  cycles: CycleResult[];
  history: History;
  finishedAt: string;
  reportPath: string;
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

const STATE_TAG: Record<TestState, "pass" | "warn" | "fail"> = { healthy: "pass", fixed: "pass", flaky: "warn", regressed: "fail" };
const CYCLE_TAG: Record<CycleResult["status"], string> = { done: "pass", failed: "fail", skipped: "" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type ShiftTotals = ReturnType<typeof totals>;

function shiftLineTwo(t: ShiftTotals): string {
  if (t.ran === 0) return "No cycle ran overnight.";
  if (t.fixed === 0 && t.regressions === 0) {
    return t.unresolved ? `${plural(t.unresolved, "test")} still ${t.unresolved === 1 ? "needs" : "need"} you.` : "A quiet night. Nothing new broke.";
  }
  // A no-break space keeps each number on the same line as its noun.
  const glue = (text: string) => text.replace(" ", "\u00a0");
  return `${glue(plural(t.fixed, "verified fix", "verified fixes"))}, ${glue(plural(t.regressions, "regression"))} caught.`;
}

function shiftWrongSection(input: ShiftReportInput, t: ShiftTotals): SectionParts {
  const { meta } = input;
  const items = [
    ...regressedDuringShift(input.history, meta.startedAt).map(
      (r) => `<li><span><span class="tag fail">Regressed</span></span><span><b>${esc(splitTestId(r.entry.testId).name)}</b> stopped holding at ${clockTag(r.at)}. ${esc(r.reason)} Now ${esc(r.entry.state)}.</span></li>`,
    ),
    ...t.failed.map((c) => `<li><span><span class="tag fail">Cycle ${c.cycle}</span></span><span>The cycle failed: ${esc(c.error ?? "no error was recorded")}</span></li>`),
    ...(meta.resumes > 0
      ? [`<li><span><span class="tag warn">Crash</span></span><span>The shift was killed and resumed ${plural(meta.resumes, "time")}. Each resume picked up from the last saved checkpoint, and finished cycles were not run again.</span></li>`]
      : []),
    ...(t.unresolved ? [`<li><span><span class="tag fail">Unresolved</span></span><span>${plural(t.unresolved, "test")} left unresolved or rejected. Each cycle's report below says what was tried.</span></li>`] : []),
  ];
  return {
    label: "What went wrong",
    title: items.length ? `${plural(items.length, "thing")} went wrong. <span class="soft">Here they are first.</span>` : `Nothing went wrong. <span class="soft">A quiet night.</span>`,
    body: items.length ? `<div class="card"><ul class="issues">${items.join("")}</ul></div>` : `<div class="card pad"><p class="ok" style="margin:0">Every cycle finished and every fix held.</p></div>`,
  };
}

function cyclesSection(input: ShiftReportInput, t: ShiftTotals): SectionParts {
  const { meta, cycles } = input;
  const rows = cycles
    .map(
      (c) =>
        `<tr><td class="num">${c.cycle}</td><td>${clockTag(c.startedAt ?? c.scheduledAt)}</td><td><span class="tag ${CYCLE_TAG[c.status]}">${cap(c.status)}</span></td><td class="num">${c.flaky}</td><td class="num">${c.fixed}</td><td class="num">${c.skipped}</td><td class="num">${c.rechecked}</td><td class="num">${c.regressions.length}</td><td>${c.status === "skipped" ? "" : `<a href="${esc(c.runId)}.html">Open report</a>`}</td></tr>`,
    )
    .join("");
  const table = cycles.length
    ? `<div class="card pad"><div class="tscroll"><table><thead><tr><th>Cycle</th><th>Started</th><th>Status</th><th>Flaky</th><th>Fixed</th><th>Handled before</th><th>Re-checked</th><th>Regressions</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></div>`
    : `<div class="card pad empty">No cycle has run yet.</div>`;
  return {
    label: "Hour by hour",
    title: `${plural(t.ran, "cycle")} ran, <span class="soft">one every ${Math.round(meta.intervalMs / 60_000)} min.</span>`,
    intro: "Each cycle rechecked earlier fixes, looked for new flaky tests and tried to fix them. Every cycle has its own Morning Report with the diffs and the proof.",
    body: `${table}<div class="safe"><span><b>Nothing was merged.</b> Every fix waits on its own branch for your review.</span></div>`,
  };
}

function testsSection(input: ShiftReportInput): SectionParts {
  const tests = tracked(input.history);
  const counts = STATE_ORDER.map((st) => [st, tests.filter((e) => e.state === st).length] as const).filter(([, n]) => n > 0);
  const since = (iso: string) => (iso >= input.meta.startedAt ? `changed ${clockTag(iso)}` : "before this shift");
  const rows = tests
    .map((e) => `<li><span><span class="tag ${STATE_TAG[e.state]}">${cap(e.state)}</span></span><div>${testLabel(e.testId)}</div><span class="since">${since(e.since)}</span></li>`)
    .join("");
  return {
    label: "Every tracked test",
    title: tests.length
      ? `${counts.map(([st, n]) => `${n} ${st}`).join(", ")}. <span class="soft">${plural(tests.length, "test")} watched.</span>`
      : "No flaky tests have been tracked yet.",
    intro: tests.length ? "A fixed test stays watched. If its fix stops holding, it turns regressed and shows up first." : undefined,
    body: tests.length ? `<div class="card"><ul class="issues tests">${rows}</ul></div>` : "",
  };
}

export function renderShiftReportHtml(input: ShiftReportInput): string {
  const { meta, finishedAt } = input;
  const t = totals(input.cycles);
  const lede = `While you slept, miro watched ${repoTag(meta.config.repoDir)}: ${t.ran} of ${plural(meta.cycleCount, "cycle")} ran between ${clockTag(meta.startedAt)} and ${clockTag(finishedAt)}. Nothing was merged.`;
  const summary = figures([
    { k: "Verified fixes", v: String(t.fixed), c: "waiting for your review", tone: "pass" },
    { k: "Regressions caught", v: String(t.regressions), c: "by the regression watch", ...(t.regressions ? { tone: "fail" as const } : {}) },
    { k: "Needs you", v: String(t.unresolved), c: "unresolved or rejected", ...(t.unresolved ? { tone: "fail" as const } : {}) },
    { k: "Crash resumes", v: String(meta.resumes), c: plural(t.failed.length, "failed cycle"), ...(meta.resumes ? { tone: "warn" as const } : {}) },
  ]);
  return reportPage({
    title: `Shift Report — ${meta.shiftId}`,
    label: "Shift report",
    chip: meta.shiftId,
    dateIso: finishedAt,
    kicker: `${repoTag(meta.config.repoDir)}<i>/</i>${esc(duration(meta.startedAt, finishedAt))} overnight`,
    lineTwo: shiftLineTwo(t),
    lede,
    summary,
    body: sections([shiftWrongSection(input, t), cyclesSection(input, t), testsSection(input)]),
    footer: `Shift log <code>runs/${esc(meta.shiftId)}.jsonl</code>`,
  });
}

export function writeShiftReport(input: Omit<ShiftReportInput, "reportPath"> & { reportPath: string }): { reportPath: string; htmlPath: string } {
  mkdirSync(dirname(input.reportPath), { recursive: true });
  writeFileSync(input.reportPath, renderShiftReport(input), "utf8");
  const htmlPath = input.reportPath.replace(/\.md$/, "") + ".html";
  writeFileSync(htmlPath, renderShiftReportHtml(input), "utf8");
  return { reportPath: input.reportPath, htmlPath };
}
