import { AGENT_ROLES, handoffLanes, type HandoffLane } from "../tools/handoff.ts";
import { diffHtml } from "./diffView.ts";
import { handledText, impactFigures, type AttemptOutcome, type MorningReportInput, type TestFixOutcome } from "./morningReport.ts";
import {
  clockTag,
  dots,
  duration,
  esc,
  figures,
  humanize,
  pct,
  plural,
  reportPage,
  repoTag,
  sections,
  splitTestId,
  testLabel,
  usd,
  type Figure,
  type SectionParts,
} from "./reportTheme.ts";
import { laneLabel, timelineHtml } from "./timeline.ts";

export { esc, REPORT_CSS } from "./reportTheme.ts";

/** The command a human runs to look at a fix. Never a merge: Night Shift merges nothing. */
export function reviewCommand(o: TestFixOutcome): string | undefined {
  if (o.status !== "fixed") return undefined;
  if (o.pr?.number) return `gh pr checkout ${o.pr.number}`;
  const branch = o.pr?.branchName ?? o.attempts.find((a) => a.status === "passed")?.branchName;
  return branch ? `git diff main...${branch}` : undefined;
}

/** What each anti-cheat rule caught, in plain words. */
const RULE_TEXT: Record<string, string> = {
  "no-skip-or-only": "Skipped or focused a test",
  "no-deleted-tests": "Deleted a test",
  "no-deleted-assertions": "Deleted an assertion",
  "no-retry-wrapper": "Retried the test until it passed",
  "no-raised-timeout": "Raised a timeout",
  "no-added-sleep": "Added a sleep to wait out the race",
  "no-loosened-assertion": "Loosened an assertion",
  "scope-max-lines": "Changed too many lines",
  "scope-no-new-deps": "Touched a dependency file",
  "scope-allowed-files": "Edited a file outside the fix's scope",
  "empty-diff": "Proposed no change",
};

/** A Gatekeeper reason without its "[intent-review:file]" source tag. */
const cleanReason = (r: string) => r.replace(/^\[[^\]]*\]\s*/, "");

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);
const passedAttempt = (o: TestFixOutcome) => o.attempts.find((a) => a.status === "passed");
type Change = { lead: TestFixOutcome; members: TestFixOutcome[] };
/** The tests one change fixed: the group's own list when there is one, else the outcomes that share it. */
const changeTests = ({ lead, members }: Change): string[] => lead.group?.members ?? members.map((x) => x.testId);
const copyCommand = (cmd: string) => `<div class="cmd"><code title="${esc(cmd)}">${esc(cmd)}</code><button type="button" class="copy" data-copy="${esc(cmd)}">Copy</button></div>`;

interface Model {
  input: MorningReportInput;
  fixed: TestFixOutcome[];
  rejected: TestFixOutcome[];
  unresolved: TestFixOutcome[];
  problems: TestFixOutcome[];
  /** Fixed outcomes, one per change: a group's members share their lead's fix. */
  changes: Change[];
  cheats: { o: TestFixOutcome; a: AttemptOutcome }[];
  lanes: HandoffLane[];
  /** Flaky tests this run worked on (not those an earlier shift cycle handled). */
  total: number;
}

function buildModel(input: MorningReportInput): Model {
  const { outcomes } = input;
  const fixed = outcomes.filter((o) => o.status === "fixed");
  const rejected = outcomes.filter((o) => o.status === "rejected");
  const unresolved = outcomes.filter((o) => o.status === "unresolved");
  const byChange = new Map<string, Change>();
  for (const o of fixed) {
    const key = o.group?.groupId ?? o.testId;
    const entry = byChange.get(key);
    if (!entry) byChange.set(key, { lead: o, members: [o] });
    else entry.members.push(o);
  }
  for (const entry of byChange.values()) {
    const lead = entry.members.find((m) => m.testId === entry.lead.group?.lead);
    if (lead) entry.lead = lead;
  }
  return {
    input,
    fixed,
    rejected,
    unresolved,
    problems: [...rejected, ...unresolved],
    changes: [...byChange.values()],
    cheats: outcomes.flatMap((o) => o.attempts.filter((a) => a.status === "rejected_by_gate" && a.gate).map((a) => ({ o, a }))),
    lanes: handoffLanes(input.handoffs ?? []),
    total: input.detection.flaky.length - (input.alreadyHandled?.length ?? 0),
  };
}

// ---------- The headline ----------

function lineTwo(m: Model): string {
  if (m.total > 0) return `${m.fixed.length} of ${m.total} fixed and proven.`;
  return m.input.alreadyHandled?.length ? "Nothing new tonight." : "No flaky tests tonight.";
}

function lede(m: Model): string {
  const { detection } = m.input;
  const handled = m.input.alreadyHandled?.length ?? 0;
  const found = `found <b>${plural(detection.flaky.length, "flaky test")}</b>${handled ? ` (${handled} handled in an earlier cycle)` : ""} among ${detection.testsSeen}`;
  const parts = [
    `While you slept, miro reran ${repoTag(detection.repoDir)} ${plural(detection.totalRuns, "time")} in shuffled order and ${found}.`,
  ];
  if (m.fixed.length) parts.push(`${plural(m.fixed.length, "fix", "fixes")} passed the Gatekeeper and every verification rerun.`);
  if (m.problems.length) parts.push(`${plural(m.problems.length, "test")} still need${m.problems.length === 1 ? "s" : ""} you.`);
  parts.push("Nothing was merged.");
  return parts.join(" ");
}

function headlineFigures(m: Model): string {
  const { detection } = m.input;
  const groupedNote = m.changes.map(changeTests).filter((ids) => ids.length > 1).map((ids) => `1 fix resolved ${ids.length} tests`);
  const items: Figure[] = [
    {
      k: "Fixed and proven",
      v: String(m.fixed.length),
      c: groupedNote.length ? groupedNote.join(" · ") : `${plural(m.changes.length, "change")}, every check passed`,
      tone: m.fixed.length ? "pass" : undefined,
    },
    { k: "Needs you", v: String(m.problems.length), c: `${m.rejected.length} rejected, ${m.unresolved.length} unresolved`, tone: m.problems.length ? "fail" : undefined },
    { k: "Flaky tests found", v: String(detection.flaky.length), c: `among ${detection.testsSeen} tests, ${plural(detection.totalRuns, "rerun")}` },
  ];
  const impact = m.input.impact && m.total > 0 ? impactFigures(m.input.impact) : null;
  if (!impact) return figures(items);
  const saved = impact.time.label.includes("saved");
  items.push({ k: saved ? "CI time saved / month" : "CI time lost / month", v: impact.time.value, c: `estimate · ${impact.time.detail}`, tone: saved ? "pass" : "warn" });
  return `${figures(items)}<p class="note"><b>${esc(impact.builds.value)}</b> ${esc(impact.builds.label)} · ${esc(impact.builds.detail)}. ${esc(m.input.impact!.assumptions)}</p>`;
}

// ---------- 01 What went wrong ----------

type WrongItem = { tag: "fail" | "warn"; label: string; text: string };

/** Everything that went wrong, in one list: crashes, regressions, transient errors, tests left unresolved. */
function wrongItems(input: MorningReportInput): WrongItem[] {
  const { outcomes, detection, budget } = input;
  const resumes = input.resumesSurvived ?? 0;
  const transient = outcomes.filter((o) => o.retryable);
  const unresolved = outcomes.filter((o) => o.status === "unresolved" && !o.retryable);
  const rejected = outcomes.filter((o) => o.status === "rejected");
  const regressions = input.regressions ?? [];
  const items: WrongItem[] = [];
  if (resumes > 0) {
    const at = input.resumedAt?.length ? ` (resumed at ${input.resumedAt.map(clockTag).join(", ")})` : "";
    items.push({ tag: "warn", label: "Crash", text: `The run was killed and resumed ${plural(resumes, "time")}${at}. Each resume picked up from the last saved checkpoint.` });
  }
  if (regressions.length) items.push({ tag: "fail", label: "Regressed", text: `${plural(regressions.length, "verified fix", "verified fixes")} stopped holding on newer code.` });
  if (transient.length) items.push({ tag: "warn", label: "Transient", text: `${plural(transient.length, "test")} hit a transient error (network, provider or key). Resume will retry them.` });
  if (unresolved.length) items.push({ tag: "fail", label: "Unresolved", text: `${plural(unresolved.length, "test")} stayed unresolved after every attempt.` });
  if (rejected.length) items.push({ tag: "fail", label: "Rejected", text: `${plural(rejected.length, "test")} had every fix rejected by the Gatekeeper.` });
  if (budget.spentUsd >= budget.budgetUsd) items.push({ tag: "fail", label: "Budget", text: `The model budget ran out (${usd(budget.spentUsd)} of ${usd(budget.budgetUsd)}).` });
  if (detection.alwaysFailing.length) items.push({ tag: "warn", label: "Broken", text: `${plural(detection.alwaysFailing.length, "test")} failed on every run: broken, not flaky, so left alone.` });
  return items;
}

function wrongSection(m: Model): SectionParts {
  const items = wrongItems(m.input);
  const regressions = (m.input.regressions ?? [])
    .map((r) => `<div class="card pad"><div class="top"><span class="tag fail">Regressed</span><span class="tag mono">fixed in ${esc(r.fixedIn)}</span></div><div style="margin-top:14px">${testLabel(r.testId)}</div><p class="why">${esc(r.reason)}</p></div>`)
    .join("");
  const list = items.length
    ? `<div class="card"><ul class="issues">${items.map((w) => `<li><span><span class="tag ${w.tag}">${esc(w.label)}</span></span><span>${w.text}</span></li>`).join("")}</ul></div>`
    : `<div class="card pad"><p class="ok" style="margin:0">Nothing went wrong in this run.</p></div>`;
  return {
    label: "What went wrong",
    title: items.length ? `${plural(items.length, "thing")} went wrong. <span class="soft">Here they are first.</span>` : `Nothing went wrong. <span class="soft">A quiet night.</span>`,
    body: `${list}${regressions ? `<div style="margin-top:16px">${regressions}</div>` : ""}`,
  };
}

// ---------- 02 Start here: the review queue ----------

function reviewSection(m: Model): SectionParts {
  const rows = m.changes
    .map((c) => ({ lead: c.lead, more: changeTests(c).length - 1, cmd: reviewCommand(c.lead) }))
    .filter((r): r is { lead: TestFixOutcome; more: number; cmd: string } => Boolean(r.cmd))
    .map(
      (r, i) =>
        `<div class="row"><span class="idx">${String(i + 1).padStart(2, "0")}</span><div>${testLabel(r.lead.testId)}${r.more > 0 ? `<div class="tfile">also fixes ${plural(r.more, "more test")}</div>` : ""}</div>${copyCommand(r.cmd)}</div>`,
    );
  const safe = `<div class="safe"><span><b>Nothing was merged.</b> ${m.input.awaitingApproval === false ? "Run completed." : "Waiting for your approval."} Every change was made in an isolated copy of your repo, so your working tree has 0 edits.</span></div>`;
  return {
    label: "Needs you first",
    title: rows.length ? `${plural(rows.length, "fix", "fixes")} waiting for your review.` : "No fixes are ready to review.",
    intro: rows.length ? "Each fix sits on its own branch. Read the diff, then open the pull request yourself." : undefined,
    body: `${rows.length ? `<div class="card queue">${rows.join("")}</div>` : `<div class="card pad empty">No fixes are ready to review.</div>`}${safe}`,
  };
}

// ---------- 03 Fixed and proven ----------

function checkChips(a: AttemptOutcome | undefined, attempts: number): string {
  const chips: string[] = [];
  if (a?.gate) {
    const broken = a.gate.violations.length;
    chips.push(`<span class="tag ${broken ? "fail" : "pass"}">Anti-cheat · ${broken ? plural(broken, "rule") + " broken" : "0 rules broken"}</span>`);
    const review = a.gate.intentReview;
    if (review) chips.push(`<span class="tag ${review.approved ? "pass" : "fail"}">Reviewer · ${review.approved ? "approved" : "rejected"}${review.confidence ? ` ${review.confidence}%` : ""}</span>`);
    const sonar = a.gate.sonar.status === "OK" ? "OK" : a.gate.sonar.status.toLowerCase();
    chips.push(`<span class="tag ${a.gate.sonar.passed ? "pass" : "warn"}">SonarQube · ${esc(sonar)}</span>`);
  }
  if (a && attempts > 1) chips.push(`<span class="tag warn">Attempt ${a.attempt} of ${attempts}</span>`);
  return chips.length ? `<div class="checks">${chips.join("")}</div>` : "";
}

type Verification = NonNullable<AttemptOutcome["verification"]>;

/** Detection's count for a test: failures first, since detection does not record their order. */
const beforeRow = (o: TestFixOutcome): string =>
  `<div class="pr"><span class="pk">Before</span><div>${dots({ pass: o.runsBefore - o.failuresBefore, fail: o.failuresBefore }, `${o.failuresBefore} of ${o.runsBefore} runs failed`, true)}<div class="pc"><b>${o.failuresBefore} of ${o.runsBefore}</b> runs failed (${pct(o.failureRateBefore)})</div></div></div>`;

/** Verification runs in order: passes, the failure it stopped at, then the planned runs it never needed. */
function verifyDots(v: Verification): string {
  const skip = Math.max(0, v.expectedRuns - v.totalRuns);
  const label = `${v.targetPasses} passed, ${v.targetFailures} failed${skip ? `, ${skip} not run` : ""}, of ${v.expectedRuns} planned`;
  return dots({ pass: v.targetPasses, fail: v.targetFailures, skip }, label);
}

function proofRows(o: TestFixOutcome, a: AttemptOutcome | undefined): string {
  const v = a?.verification;
  if (!v) return `<div class="proof">${beforeRow(o)}</div>`;
  const replayed = v.failingSeedsTested?.length ? `, including the ${plural(v.failingSeedsTested.length, "order")} that failed before` : "";
  const after = `<div class="pr"><span class="pk">After</span><div>${verifyDots(v)}<div class="pc"><b>${v.targetPasses} of ${v.expectedRuns}</b> shuffled reruns passed${replayed}</div></div></div>`;
  return `<div class="proof">${beforeRow(o)}${after}</div>`;
}

function fixCard(change: Change): string {
  const { lead } = change;
  const tests = changeTests(change);
  const a = passedAttempt(lead);
  const { file, name } = splitTestId(lead.testId);
  const category = lead.diagnosis?.category ? `<span class="tag">${esc(humanize(lead.diagnosis.category))}</span>` : "";
  const group = tests.length > 1 ? `<span class="tag mono">1 fix · ${tests.length} tests</span>` : "";
  const others = tests.filter((id) => id !== lead.testId).map((id) => esc(splitTestId(id).name));
  const review = a?.gate?.intentReview?.summary;
  const cmd = reviewCommand(lead);
  return `<article class="card fix"><div class="main"><div class="top"><span class="tag pass">Fixed</span>${category}${group}</div>
<h3>${esc(name)}</h3>${file ? `<div class="tfile">${esc(file)}</div>` : ""}
${lead.diagnosis ? `<p class="cause"><b>Cause.</b> ${esc(lead.diagnosis.rootCause)}</p>` : ""}${others.length ? `<p class="also">The same change also fixed <b>${others.join("</b>, <b>")}</b>.</p>` : ""}
${proofRows(lead, a)}${checkChips(a, lead.attempts.length)}${review ? `<blockquote class="quote">${esc(review)}<cite>Intent reviewer</cite></blockquote>` : ""}${cmd ? copyCommand(cmd) : ""}</div>
<div class="side">${diffHtml(a?.diff)}</div></article>`;
}

function fixedSection(m: Model): SectionParts {
  const n = m.fixed.length;
  return {
    label: "What worked",
    title: n
      ? `${plural(n, "flaky test")} fixed${m.changes.length !== n ? ` by ${plural(m.changes.length, "change")}` : ""}, <span class="soft">each proven by shuffled reruns.</span>`
      : `No fixes were ready. <span class="soft">The section above says why.</span>`,
    intro: n ? "Before: how often the test failed during detection. After: the verification reruns of the fixed code, in new random orders and in the orders that failed." : undefined,
    body: n ? m.changes.map(fixCard).join("") : `<div class="card pad empty">No fixes were ready in this run.</div>`,
  };
}

// ---------- 04 Still flaky ----------

/** What went wrong in a failed verification, in words. Verification stops at the first failing batch. */
function verifyLine(v: Verification): string {
  const skipped = v.expectedRuns - v.totalRuns;
  const rest = skipped > 0 ? `; the other ${skipped} planned ${skipped === 1 ? "run was" : "runs were"} skipped` : "";
  if (v.targetFailures > 0) return `Failed ${v.targetFailures} of ${v.totalRuns} reruns${rest}.`;
  if (v.regressions.length) return `The test passed, but it broke ${plural(v.regressions.length, "other test")}: ${v.regressions.map((id) => splitTestId(id).name).join(", ")}.`;
  return `Only ${v.targetPasses} of ${v.expectedRuns} reruns ran the test; it may have been skipped or deleted.`;
}

/** Why a test is still flaky, from its last attempt when there is one. */
function whyStopped(o: TestFixOutcome): string {
  const last = o.attempts.at(-1);
  if (!last || last.status === "passed") return o.finalReason;
  const none = o.attempts.length > 1 ? `None of the ${o.attempts.length} fixes held.` : "The fix did not hold.";
  if (last.status === "failed_verification" && last.verification) return `${none} The last one: ${lowerFirst(verifyLine(last.verification))}`;
  if (last.status === "rejected_by_gate") return `${none} The Gatekeeper rejected the last one.`;
  return o.finalReason;
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

function attemptStep(a: AttemptOutcome): string {
  if (a.status === "rejected_by_gate") {
    const rules = a.gate?.violations.map((v) => RULE_TEXT[v.rule] ?? v.rule) ?? [];
    const why = rules.length ? rules.join("; ") : cleanReason(a.gate?.reasons[0] ?? "The Gatekeeper rejected the change.");
    return `<li class="fail"><span class="n">${a.attempt}</span><div><b>Blocked by the Gatekeeper</b><p>${esc(why)}</p></div></li>`;
  }
  const v = a.verification;
  if (a.status === "failed_verification" && v) {
    return `<li class="fail"><span class="n">${a.attempt}</span><div><b>Failed verification</b><p>${esc(verifyLine(v))}</p>${verifyDots(v)}</div></li>`;
  }
  if (a.status === "passed") return `<li class="pass"><span class="n">${a.attempt}</span><div><b>Passed every check</b></div></li>`;
  return `<li class="warn"><span class="n">${a.attempt}</span><div><b>${a.status === "error" ? "Stopped by an error" : "Failed verification"}</b><p>${esc(a.error ?? "No details were recorded.")}</p></div></li>`;
}

function stillCard(o: TestFixOutcome): string {
  const { file, name } = splitTestId(o.testId);
  const steps = o.attempts.length ? `<ol class="steps">${o.attempts.map(attemptStep).join("")}</ol>` : `<p class="empty" style="margin:0">No fix was attempted.</p>`;
  return `<article class="card still"><div class="main"><div class="top"><span class="tag ${o.status === "rejected" ? "warn" : "fail"}">${esc(humanize(o.status))}</span>${o.diagnosis ? `<span class="tag">${esc(humanize(o.diagnosis.category))}</span>` : ""}${o.retryable ? `<span class="tag warn">Transient: resume will retry this</span>` : ""}</div>
<h3>${esc(name)}</h3>${file ? `<div class="tfile">${esc(file)}</div>` : ""}
<div class="proof">${beforeRow(o)}</div>
${o.diagnosis ? `<p class="cause"><b>Cause.</b> ${esc(o.diagnosis.rootCause)}</p>` : ""}<p class="why"><b>Why it stopped.</b> ${esc(whyStopped(o))}</p>${o.diagnosis?.suggestedFix ? `<p class="why"><b>Where to start.</b> ${esc(o.diagnosis.suggestedFix)}</p>` : ""}</div>
<div class="side"><p class="eyebrow">${plural(o.attempts.length, "attempt")}</p>${steps}</div></article>`;
}

function stillSection(m: Model): SectionParts | null {
  if (!m.problems.length) return null;
  return {
    label: "Still flaky",
    title: `${plural(m.problems.length, "test")} still need${m.problems.length === 1 ? "s" : ""} you. <span class="soft">Here is what was tried.</span>`,
    body: m.problems.map(stillCard).join(""),
  };
}

// ---------- Earlier in the shift ----------

function handledSection(m: Model): SectionParts | null {
  const handled = m.input.alreadyHandled ?? [];
  if (!handled.length) return null;
  const rows = handled.map((h) => `<tr><td>${testLabel(h.testId)}</td><td>${esc(handledText(h.status))}</td><td><span class="tag mono">${esc(h.runId)}</span></td></tr>`).join("");
  return {
    label: "Earlier in this shift",
    title: `${plural(handled.length, "test")} left alone: <span class="soft">handled in an earlier cycle.</span>`,
    body: `<div class="card pad"><table><thead><tr><th>Test</th><th>Status</th><th>Run</th></tr></thead><tbody>${rows}</tbody></table></div>`,
  };
}

// ---------- 05 Cheats blocked ----------

function cheatCard({ o, a }: { o: TestFixOutcome; a: AttemptOutcome }): string {
  const rules = a.gate!.violations.map((v) => `<span class="tag fail" title="${esc(v.message)}">${esc(RULE_TEXT[v.rule] ?? v.rule)}</span>`);
  const reasons = a.gate!.reasons.slice(0, 1).map((r) => esc(cleanReason(r)));
  const later = o.attempts.find((x) => x.attempt > a.attempt && x.status === "passed");
  const then = later ? `Then: <b>fixed for real on attempt ${later.attempt}</b>.` : `Then: <b>${esc(o.status)}</b>, see above.`;
  return `<article class="card cheat"><div class="pad"><div class="rules">${rules.length ? rules.join("") : `<span class="tag fail">Rejected by review</span>`}<span class="tag mono">attempt ${a.attempt}</span></div>
<h3>${esc(splitTestId(o.testId).name)}</h3>${reasons.length ? `<p class="said">${reasons.join(" ")}</p>` : ""}<p class="then">${then}</p></div>${a.diff ? diffHtml(a.diff, 18) : ""}</article>`;
}

function noCheatsTitle(m: Model): string {
  const tried = m.input.outcomes.some((o) => o.attempts.length > 0);
  return tried ? `No cheat fixes were attempted. <span class="soft">Every change went after a cause.</span>` : "No fixes were attempted, so none were blocked.";
}

function cheatsSection(m: Model): SectionParts {
  const n = m.cheats.length;
  return {
    label: "Cheats blocked",
    title: n ? `${plural(n, "fix", "fixes")} rejected <span class="soft">for hiding the problem.</span>` : noCheatsTitle(m),
    intro: "The Gatekeeper rejects any change that makes a test pass without fixing why it fails: skips, sleeps, retries, raised timeouts, deleted or loosened assertions, new dependencies.",
    body: n > 1 ? `<div class="grid2">${m.cheats.map(cheatCard).join("")}</div>` : m.cheats.map(cheatCard).join(""),
  };
}

// ---------- 06 The night ----------

/** The relay in one line: how many tests (or groups) reached each agent, and how often work was sent back to it. */
function relayHtml(lanes: HandoffLane[]): string {
  const relay = AGENT_ROLES.map((role) => ({
    role,
    reached: lanes.filter((l) => l.stages.some((st) => st.role === role)).length,
    back: lanes.reduce((n, l) => n + l.stages.filter((st) => st.back && st.role === role).length, 0),
  })).filter((r) => r.reached > 0);
  if (!relay.length) return "";
  const steps = relay
    .map((r, i) => {
      const title = `${r.reached} lane${r.reached === 1 ? "" : "s"} reached the ${roleName(r.role)}${r.back ? `, sent back ${r.back}×` : ""}`;
      return `${i ? "<i>→</i>" : ""}<span class="tag${r.back ? " warn" : ""}" title="${esc(title)}">${esc(roleName(r.role))} · ${r.reached}${r.back ? ` · ${r.back} sent back` : ""}</span>`;
    })
    .join("");
  return `<div class="relay"><span class="k">Agent relay</span>${steps}</div>`;
}

/** One lane per test: the agents its work passed through, with what each handed on (hover). */
function laneHtml(lane: HandoffLane, outcome: TestFixOutcome | undefined): string {
  const last = lane.stages.length - 1;
  const steps = lane.stages
    .map((st, i) => {
      const cls = st.back ? "warn" : i === last && outcome?.status === "fixed" ? "pass" : i === last && outcome ? "fail" : "";
      const title = st.artifact ? ` title="${esc(st.attempt ? `Attempt ${st.attempt}: ${st.artifact}` : st.artifact)}"` : "";
      const sep = i === 0 ? "" : `<i>${st.back ? "↩" : "→"}</i>`;
      return `${sep}<span class="tag${cls ? ` ${cls}` : ""}"${title}>${esc(roleName(st.role))}</span>`;
    })
    .join("");
  const more = lane.groupId && outcome?.group ? ` + ${outcome.group.members.length - 1} more (same root cause)` : "";
  return `<div class="lane"><div class="tname">${esc((lane.testId ?? lane.groupId ?? "run") + more)}</div><div class="flow">${steps}</div></div>`;
}

function nightSection(m: Model): SectionParts {
  const { input, lanes } = m;
  const handoffCount = input.handoffs?.length ?? 0;
  const sentBack = lanes.reduce((n, l) => n + l.stages.filter((st) => st.back).length, 0);
  const title = `${plural(handoffCount, "hand-off")} between the agents, <span class="soft">${sentBack} sent back for another try.</span>`;
  if (!lanes.length) {
    return { id: "handoffs", label: "How the agents worked", title, body: `<div class="card pad empty">No agent hand-offs were logged in this run.</div>` };
  }
  const outcomeOf = (l: HandoffLane) => input.outcomes.find((o) => o.testId === l.testId);
  const detectionEnd = input.handoffs?.find((h) => h.from === "runner")?.ts;
  const chart = timelineHtml({
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    detectionEnd,
    detectionLabel: plural(input.detection.totalRuns, "rerun"),
    resumedAt: input.resumedAt ?? [],
    lanes: lanes.map((lane) => {
      const o = outcomeOf(lane);
      return { ...laneLabel(lane.testId, o?.group?.members.length), lane, status: o ? (o.status === "fixed" ? "pass" : "fail") : undefined };
    }),
  });
  return {
    id: "handoffs",
    label: "How the agents worked",
    title,
    intro: "Each bar is an agent holding a test's work. Long idle stretches are squeezed so the work stays readable.",
    body: `${chart}${relayHtml(lanes)}<details><summary>Every hand-off, test by test</summary><div class="lanes">${lanes.map((l) => laneHtml(l, outcomeOf(l))).join("")}</div></details>`,
  };
}

// ---------- 07 Cost and resilience ----------

function costSection(m: Model): SectionParts {
  const { budget, outcomes, detection } = m.input;
  const resumes = m.input.resumesSurvived ?? 0;
  const verifyRuns = outcomes.reduce((n, o) => n + o.attempts.reduce((k, a) => k + (a.verification?.totalRuns ?? 0), 0), 0);
  const sonarCount = outcomes.reduce((n, o) => n + (o.sonarIssues?.length ?? 0), 0);
  const tokens = budget.inputTokens + budget.outputTokens;
  const items: Figure[] = [
    { k: "Model spend", v: usd(budget.spentUsd), c: `of ${usd(budget.budgetUsd)} budget · ${plural(budget.calls, "model call")} · ${tokens.toLocaleString("en-US")} tokens` },
    { k: "Crash resumes survived", v: String(resumes), c: resumes ? "picked up from the last checkpoint each time" : "the run was never interrupted", tone: resumes ? "warn" : undefined },
    { k: "Suite reruns", v: String(detection.totalRuns + verifyRuns), c: `${detection.totalRuns} to find, ${verifyRuns} to verify` },
    { k: "SonarQube issues shown", v: String(sonarCount), c: "open issues in the files involved, sent to the agents" },
  ];
  return {
    label: "Cost and resilience",
    title: `The whole night cost ${esc(usd(budget.spentUsd))}. <span class="soft">${resumes ? `It survived ${plural(resumes, "crash", "crashes")}.` : "No crashes."}</span>`,
    body: figures(items),
  };
}

/** Self-contained HTML Morning Report: the headline, what went wrong, what needs you, and the proof. */
export function renderMorningReportHtml(input: MorningReportInput): string {
  const m = buildModel(input);
  const parts = [wrongSection(m), reviewSection(m), fixedSection(m), stillSection(m), handledSection(m), cheatsSection(m), nightSection(m), costSection(m)].filter(
    (s): s is SectionParts => s !== null,
  );
  return reportPage({
    title: `Morning Report — ${input.runId}`,
    label: "Morning report",
    chip: input.runId,
    dateIso: input.finishedAt,
    kicker: `${repoTag(input.detection.repoDir)}<i>/</i>${esc(duration(input.startedAt, input.finishedAt))} on shift`,
    lineTwo: lineTwo(m),
    lede: lede(m),
    summary: headlineFigures(m),
    body: sections(parts),
    footer: `Run log <code>runs/${esc(input.runId)}.jsonl</code>`,
  });
}
