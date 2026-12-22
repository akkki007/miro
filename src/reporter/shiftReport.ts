import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { History, TestHistoryEntry, TestState } from "../tools/history.ts";
import type { ImpactEstimate } from "../tools/impact.ts";
import type { CycleResult, ShiftMeta } from "../workflow/shift.ts";
import { clockTag, counted, duration, esc, figures, icon, plural, repoTag, reportPage, sections, splitTestId, testLabel, type SectionParts } from "./reportTheme.ts";
import { type AlertSummary, savedLine } from "./webhook.ts";
import type { Briefing } from "./briefingAudio.ts";

export interface ShiftReportInput {
  meta: ShiftMeta;
  cycles: CycleResult[];
  history: History;
  finishedAt: string;
  reportPath: string;
  /** The spoken briefing (NIGHTSHIFT_BRIEFING_AUDIO): a player and transcript under the deck. */
  briefing?: Briefing;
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

const STATE_TONE: Record<TestState, "pass" | "warn" | "fail"> = { healthy: "pass", fixed: "pass", flaky: "warn", regressed: "fail" };
const CYCLE_TONE: Record<CycleResult["status"], "pass" | "fail" | "none"> = { done: "pass", failed: "fail", skipped: "none" };
const TONE_ICON = { pass: "check", fail: "alert", warn: "back" } as const;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const stateMark = (tone: "pass" | "warn" | "fail" | "none", text: string) =>
  `<span class="state ${tone}">${tone === "none" ? "" : icon(TONE_ICON[tone])}${esc(text)}</span>`;

type ShiftTotals = ReturnType<typeof totals>;

/** The finding, as a headline. */
function shiftHeadline(t: ShiftTotals): string {
  if (t.ran === 0) return "No cycle ran overnight.";
  if (t.fixed === 0 && t.regressions === 0) {
    return t.unresolved ? `${counted(t.unresolved)} ${t.unresolved === 1 ? "test still needs" : "tests still need"} you.` : "A quiet night. Nothing new broke.";
  }
  return `${counted(t.fixed)} verified ${t.fixed === 1 ? "fix" : "fixes"}. ${counted(t.regressions)} ${t.regressions === 1 ? "regression" : "regressions"} caught.`;
}

function shiftWrongAside(input: ShiftReportInput, t: ShiftTotals): string {
  const { meta } = input;
  const item = (tone: "fail" | "warn", lead: string, text: string) => `<li class="${tone}">${icon(tone === "fail" ? "alert" : "back")}<span><b>${lead}</b> ${text}</span></li>`;
  const items = [
    ...regressedDuringShift(input.history, meta.startedAt).map((r) =>
      item("fail", "Regressed.", `<b>${esc(splitTestId(r.entry.testId).name)}</b> stopped holding at ${clockTag(r.at)}. ${esc(r.reason)} Now ${esc(r.entry.state)}.`),
    ),
    ...t.failed.map((c) => item("fail", `Cycle ${c.cycle} failed.`, esc(c.error ?? "No error was recorded."))),
    ...(meta.resumes > 0
      ? [item("warn", "Crashed.", `The shift was killed and resumed ${plural(meta.resumes, "time")}. Each resume picked up from the last saved checkpoint, and finished cycles were not run again.`)]
      : []),
    ...(t.unresolved ? [item("fail", "Unresolved.", `${plural(t.unresolved, "test")} left unresolved or rejected. Each cycle's report says what was tried.`)] : []),
  ];
  if (!items.length) return `<div class="wrong"><h2>What went wrong</h2><p class="calm">${icon("check")}<span>Every cycle finished and every fix held.</span></p></div>`;
  return `<div class="wrong"><h2>${counted(items.length)} ${items.length === 1 ? "thing" : "things"} went wrong</h2><ul class="issues">${items.join("")}</ul></div>`;
}

/** The lead picture: the shift as a strip of time, one block per cycle where it ran, with what it found. */
function shiftPicture(input: ShiftReportInput): string | undefined {
  const { meta, cycles } = input;
  if (!cycles.length) return undefined;
  const start = Date.parse(meta.startedAt);
  const end = Math.max(Date.parse(meta.endsAt), Date.parse(input.finishedAt), start + 60_000);
  const pos = (iso: string) => Math.min(100, Math.max(0, ((Date.parse(iso) - start) / (end - start)) * 100));
  const blocks = cycles
    .map((c) => {
      const from = pos(c.startedAt ?? c.scheduledAt);
      const w = Math.max(1.2, pos(c.finishedAt) - from);
      const found = [c.fixed ? `${c.fixed} fixed` : "", c.regressions.length ? plural(c.regressions.length, "regression") : "", c.status === "failed" ? "failed" : ""].filter(Boolean).join(", ");
      const title = `Cycle ${c.cycle}, ${c.status}${found ? `: ${found}` : ""}`;
      return `<div class="sc ${c.status}" style="left:${from.toFixed(2)}%;width:${Math.min(w, 100 - from).toFixed(2)}%" title="${esc(title)}"><b>${c.cycle}</b></div>`;
    })
    .join("");
  const notes = cycles
    .filter((c) => c.status !== "skipped" && (c.fixed || c.regressions.length || c.status === "failed"))
    .map((c) => {
      const tone = c.status === "failed" || c.regressions.length ? "fail" : "pass";
      const text = c.status === "failed" ? "failed" : [c.fixed ? `${c.fixed} fixed` : "", c.regressions.length ? plural(c.regressions.length, "regression") : ""].filter(Boolean).join(", ");
      return `<li class="${tone}">${icon(tone === "pass" ? "check" : "alert")}<span><b>Cycle ${c.cycle}</b> at ${clockTag(c.startedAt ?? c.scheduledAt)}: ${esc(text)}</span></li>`;
    })
    .join("");
  return `<figure class="picture"><div class="strip" data-reveal><div class="sc-track">${blocks}</div><div class="sc-axis"><span>${clockTag(meta.startedAt)}</span><span>${clockTag(new Date(end).toISOString())}</span></div></div>${
    notes ? `<ul class="issues sc-notes">${notes}</ul>` : `<p class="calm">${icon("check")}<span>No cycle found anything new.</span></p>`
  }<figcaption><span class="key"><span><i class="sc-k"></i>Cycle ran</span><span><i class="sc-k failed"></i>Cycle failed</span><span><i class="sc-k skipped"></i>Skipped</span></span></figcaption></figure>`;
}

function cyclesSection(input: ShiftReportInput, t: ShiftTotals): SectionParts {
  const { meta, cycles } = input;
  const rows = cycles
    .map(
      (c) =>
        `<tr><td class="num">${c.cycle}</td><td>${clockTag(c.startedAt ?? c.scheduledAt)}</td><td>${stateMark(CYCLE_TONE[c.status], cap(c.status))}</td><td class="num">${c.flaky}</td><td class="num">${c.fixed}</td><td class="num">${c.skipped}</td><td class="num">${c.rechecked}</td><td class="num">${c.regressions.length}</td><td>${c.status === "skipped" ? "" : `<a href="${esc(c.runId)}.html">Open report</a>`}</td></tr>`,
    )
    .join("");
  const table = cycles.length
    ? `<div class="tscroll"><table><thead><tr><th class="num">Cycle</th><th>Started</th><th>Status</th><th class="num">Flaky</th><th class="num">Fixed</th><th class="num">Handled before</th><th class="num">Re-checked</th><th class="num">Regressions</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No cycle has run yet.</p>`;
  return {
    id: "cycles",
    label: "Hour by hour",
    title: `${plural(t.ran, "cycle")} ran, <span class="soft">one every ${Math.round(meta.intervalMs / 60_000)} min.</span>`,
    intro: "Each cycle rechecked earlier fixes, looked for new flaky tests and tried to fix them. Every cycle has its own Morning Report with the diffs and the proof.",
    body: `${table}<p class="calm">${icon("check")}<span><b>Nothing was merged.</b> Every fix waits on its own branch for your review.</span></p>`,
  };
}

function trackedSection(input: ShiftReportInput): SectionParts {
  const tests = tracked(input.history);
  const counts = STATE_ORDER.map((st) => [st, tests.filter((e) => e.state === st).length] as const).filter(([, n]) => n > 0);
  const since = (iso: string) => (iso >= input.meta.startedAt ? `changed at ${clockTag(iso)}` : "before this shift");
  const rows = tests.map((e) => `<tr><td>${testLabel(e.testId)}</td><td>${stateMark(STATE_TONE[e.state], cap(e.state))}</td><td class="since">${since(e.since)}</td></tr>`).join("");
  return {
    id: "tests",
    label: "Every tracked test",
    title: tests.length
      ? `${counts.map(([st, n]) => `${n} ${st}`).join(", ")}. <span class="soft">${plural(tests.length, "test")} watched.</span>`
      : "No flaky tests have been tracked yet.",
    intro: tests.length ? "A fixed test stays watched. If its fix stops holding, it turns regressed and shows up first." : undefined,
    body: tests.length ? `<table><thead><tr><th>Test</th><th>State</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table>` : "",
  };
}

export function renderShiftReportHtml(input: ShiftReportInput): string {
  const { meta, finishedAt } = input;
  const t = totals(input.cycles);
  const deck = `While you slept, miro watched ${repoTag(meta.config.repoDir)}: ${t.ran} of ${plural(meta.cycleCount, "cycle")} ran between ${clockTag(meta.startedAt)} and ${clockTag(finishedAt)}. Nothing was merged.`;
  const summary = figures([
    { k: "Verified fixes", v: String(t.fixed), c: "waiting for your review", tone: t.fixed ? "pass" : undefined },
    { k: "Regressions caught", v: String(t.regressions), c: "by the regression watch", ...(t.regressions ? { tone: "fail" as const } : {}) },
    { k: t.unresolved === 1 ? "Needs you" : "Need you", v: String(t.unresolved), c: "unresolved or rejected", ...(t.unresolved ? { tone: "fail" as const } : {}) },
    { k: "Crash resumes", v: String(meta.resumes), c: plural(t.failed.length, "failed cycle"), ...(meta.resumes ? { tone: "warn" as const } : {}) },
  ]);
  return reportPage({
    title: `Shift Report — ${meta.shiftId}`,
    paper: "The Morning Report",
    chip: `Shift ${meta.shiftId}`,
    dateIso: finishedAt,
    dateline: [repoTag(meta.config.repoDir), `${esc(duration(meta.startedAt, finishedAt))} overnight`, plural(meta.cycleCount, "cycle")],
    headline: shiftHeadline(t),
    deck,
    aside: shiftWrongAside(input, t),
    picture: shiftPicture(input),
    summary,
    body: sections([cyclesSection(input, t), trackedSection(input)]),
    footer: `Written from the shift log <code>runs/${esc(meta.shiftId)}.jsonl</code>`,
    ...(input.briefing ? { briefing: input.briefing } : {}),
  });
}

export function writeShiftReport(input: Omit<ShiftReportInput, "reportPath"> & { reportPath: string }): { reportPath: string; htmlPath: string } {
  mkdirSync(dirname(input.reportPath), { recursive: true });
  writeFileSync(input.reportPath, renderShiftReport(input), "utf8");
  const htmlPath = input.reportPath.replace(/\.md$/, "") + ".html";
  writeFileSync(htmlPath, renderShiftReportHtml(input), "utf8");
  return { reportPath: input.reportPath, htmlPath };
}
