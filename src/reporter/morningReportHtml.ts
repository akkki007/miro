import { AGENT_ROLES, handoffLanes, type HandoffLane } from "../tools/handoff.ts";
import { diffHtml } from "./diffView.ts";
import { approvalSentence, handledText, impactFigures, type AttemptOutcome, type MorningReportInput, type TestFixOutcome } from "./morningReport.ts";
import {
  clockTag,
  counted,
  dots,
  duration,
  esc,
  figures,
  humanize,
  icon,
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
import { timelineHtml } from "./timeline.ts";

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
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const needs = (n: number) => (n === 1 ? "needs" : "need");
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

// ---------- The front page ----------

/** The finding, as a headline: how many were fixed and proven, and how many still need a person. */
function headline(m: Model): string {
  if (m.total <= 0) return m.input.alreadyHandled?.length ? "Nothing new tonight." : "No flaky tests tonight.";
  const fixed = m.fixed.length;
  const left = Math.max(m.problems.length, m.total - fixed);
  const tests = (n: number) => (n === 1 ? "flaky test" : "flaky tests");
  if (fixed === 0) return `No fix held tonight. ${counted(left)} ${tests(left)} still ${needs(left)} you.`;
  if (left === 0) {
    if (fixed === 1) return "One flaky test, fixed and proven.";
    return fixed === 2 ? "Both flaky tests fixed and proven." : `All ${counted(fixed).toLowerCase()} flaky tests fixed and proven.`;
  }
  return `${counted(fixed)} ${tests(fixed)} fixed and proven. ${counted(left)} still ${needs(left)} you.`;
}

function deck(m: Model): string {
  const { detection } = m.input;
  const handled = m.input.alreadyHandled?.length ?? 0;
  const found = `found <b>${plural(detection.flaky.length, "flaky test")}</b>${handled ? ` (${handled} handled in an earlier cycle)` : ""} among ${detection.testsSeen}`;
  const parts = [`While you slept, miro reran ${repoTag(detection.repoDir)} ${plural(detection.totalRuns, "time")} in shuffled order and ${found}.`];
  const fixed = m.fixed.length;
  if (fixed) {
    const changes = m.changes.length;
    parts.push(
      changes === fixed
        ? `${counted(fixed)} ${fixed === 1 ? "fix" : "fixes"} passed the Gatekeeper and every verification rerun.`
        : `${counted(changes)} ${changes === 1 ? "change" : "changes"} fixed ${counted(fixed).toLowerCase()} of them, and each passed the Gatekeeper and every verification rerun.`,
    );
  }
  if (m.problems.length) parts.push(`${counted(m.problems.length)} ${m.problems.length === 1 ? "test" : "tests"} still ${needs(m.problems.length)} you.`);
  parts.push("Nothing was merged.");
  return parts.join(" ");
}

type WrongItem = { tone: "fail" | "warn"; lead: string; text: string };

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
    items.push({ tone: "warn", lead: "Crashed.", text: `The run was killed and resumed ${plural(resumes, "time")}${at}. Each resume picked up from the last saved checkpoint.` });
  }
  if (regressions.length) {
    const which = regressions
      .map((r) => `<span class="reg"><b>${esc(splitTestId(r.testId).name)}</b>, fixed in ${esc(r.fixedIn)}: ${esc(r.reason)}</span>`)
      .join("");
    items.push({ tone: "fail", lead: "Regressed.", text: `${plural(regressions.length, "verified fix", "verified fixes")} stopped holding on newer code.${which}` });
  }
  if (transient.length) items.push({ tone: "warn", lead: "Transient.", text: `${plural(transient.length, "test")} hit a transient error (network, provider or key). Resume will retry them.` });
  if (unresolved.length) items.push({ tone: "fail", lead: "Unresolved.", text: `${plural(unresolved.length, "test")} stayed unresolved after every attempt.` });
  if (rejected.length) items.push({ tone: "fail", lead: "Rejected.", text: `${plural(rejected.length, "test")} had every fix rejected by the Gatekeeper.` });
  if (budget.spentUsd >= budget.budgetUsd) items.push({ tone: "fail", lead: "Out of budget.", text: `The model budget ran out (${usd(budget.spentUsd)} of ${usd(budget.budgetUsd)}).` });
  if (detection.alwaysFailing.length) items.push({ tone: "warn", lead: "Broken.", text: `${plural(detection.alwaysFailing.length, "test")} failed on every run: broken, not flaky, so left alone.` });
  return items;
}

function wrongAside(m: Model): string {
  const items = wrongItems(m.input);
  if (!items.length) return `<div class="wrong"><h2>What went wrong</h2><p class="calm">${icon("check")}<span>Nothing went wrong in this run.</span></p></div>`;
  const list = items.map((w) => `<li class="${w.tone}">${icon(w.tone === "fail" ? "alert" : "back")}<span><b>${w.lead}</b> ${w.text}</span></li>`).join("");
  return `<div class="wrong"><h2>${counted(items.length)} ${items.length === 1 ? "thing" : "things"} went wrong</h2><ul class="issues">${list}</ul></div>`;
}

type Verification = NonNullable<AttemptOutcome["verification"]>;

/** Verification runs in order: passes, the failure it stopped at, then the planned runs it never needed. */
function verifyDots(v: Verification): string {
  const skip = Math.max(0, v.expectedRuns - v.totalRuns);
  const label = `${v.targetPasses} passed, ${v.targetFailures} failed${skip ? `, ${skip} not run` : ""}, of ${v.expectedRuns} planned`;
  return dots({ pass: v.targetPasses, fail: v.targetFailures, skip }, label);
}

/** Detection's count for a test: failures first, since detection does not record their order. */
const beforeDots = (o: TestFixOutcome) => dots({ pass: o.runsBefore - o.failuresBefore, fail: o.failuresBefore }, `${o.failuresBefore} of ${o.runsBefore} runs failed`, true);

/** The verification that settled a test: the passing one, or else the last that ran. */
const lastVerification = (o: TestFixOutcome) => (passedAttempt(o) ?? o.attempts.filter((a) => a.verification).at(-1))?.verification;

const STATE: Record<TestFixOutcome["status"], { tone: "pass" | "fail" | "warn"; text: string }> = {
  fixed: { tone: "pass", text: "Fixed" },
  unresolved: { tone: "fail", text: "Needs you" },
  rejected: { tone: "warn", text: "Turned back" },
};
const stateIcon = (tone: "pass" | "fail" | "warn") => icon(tone === "pass" ? "check" : tone === "fail" ? "alert" : "back");

/** The lead picture: every flaky test as dots, before and after its fix, replayed when the page opens. */
function picture(m: Model): string | undefined {
  const outcomes = [...m.input.outcomes].sort((a, b) => b.failuresBefore - a.failuresBefore);
  if (!outcomes.length) return undefined;
  const runs = outcomes[0]!.runsBefore;
  const verify = outcomes.map(lastVerification).find(Boolean)?.expectedRuns;
  const small = outcomes.some((o) => o.runsBefore > 60 || (lastVerification(o)?.expectedRuns ?? 0) > 60);
  const rows = outcomes
    .map((o) => {
      const v = lastVerification(o);
      const st = STATE[o.status];
      const cause = o.diagnosis?.category ? humanize(o.diagnosis.category) : "No cause found";
      return `<div class="ba-row"><div class="ba-name"><b>${esc(splitTestId(o.testId).name)}</b><span>${esc(cause)}</span></div>${beforeDots(o)}${
        v ? verifyDots(v) : `<span class="ba-none">No fix reached the reruns</span>`
      }<span class="ba-state ${st.tone}">${stateIcon(st.tone)}${st.text}</span></div>`;
    })
    .join("");
  const rest = "Each dot is one run of the whole suite, in a shuffled order.";
  return `<figure class="picture"><div class="ba${small ? " sm" : ""}" data-ba><div class="ba-head"><span>Flaky test</span><span>Before: ${plural(runs, "run")}</span><span>${verify ? `After: ${plural(verify, "rerun")}` : "After the fix"}</span><span></span></div>${rows}</div>
<figcaption><span class="key"><span><i class="f"></i>Failed</span><span><i class="h"></i>Passed, before</span><span><i></i>Passed, after the fix</span><span><i class="s"></i>Not needed</span></span><span data-count-label data-rest="${esc(rest)}">${esc(rest)}</span><button type="button" class="replay" data-ba-replay>Replay</button></figcaption></figure>`;
}

function headlineFigures(m: Model): string {
  const { detection, budget } = m.input;
  const groupedNote = m.changes.map(changeTests).filter((ids) => ids.length > 1).map((ids) => `1 fix resolved ${ids.length} tests`);
  const items: Figure[] = [
    {
      k: "Fixed and proven",
      v: String(m.fixed.length),
      c: groupedNote.length ? groupedNote.join(", ") : `${plural(m.changes.length, "change")}, every check passed`,
      tone: m.fixed.length ? "pass" : undefined,
    },
    { k: m.problems.length === 1 ? "Needs you" : "Need you", v: String(m.problems.length), c: `${m.rejected.length} rejected, ${m.unresolved.length} unresolved`, tone: m.problems.length ? "fail" : undefined },
    { k: "Flaky tests found", v: String(detection.flaky.length), c: `among ${detection.testsSeen} tests, ${plural(detection.totalRuns, "rerun")}` },
  ];
  const impact = m.input.impact && m.total > 0 ? impactFigures(m.input.impact) : null;
  if (impact) {
    const saved = impact.time.label.includes("saved");
    items.push({ k: saved ? "CI time saved a month" : "CI time lost a month", v: impact.time.value, c: `Estimate: ${impact.time.detail}`, tone: saved ? "pass" : "warn" });
  }
  items.push({ k: "Model spend", v: usd(budget.spentUsd), c: plural(budget.calls, "model call") });
  const note = impact ? `<p class="note"><b>${esc(impact.builds.value)}</b> ${esc(impact.builds.label)}: ${esc(impact.builds.detail)}. ${esc(m.input.impact!.assumptions)}</p>` : "";
  return `${figures(items)}${note}`;
}

// ---------- For you this morning ----------

function reviewSection(m: Model): SectionParts {
  const rows = m.changes
    .map((c) => ({ lead: c.lead, more: changeTests(c).length - 1, cmd: reviewCommand(c.lead), a: passedAttempt(c.lead) }))
    .filter((r): r is { lead: TestFixOutcome; more: number; cmd: string; a: AttemptOutcome | undefined } => Boolean(r.cmd))
    .map((r) => {
      const name = splitTestId(r.lead.testId).name;
      const gate = r.a?.gate;
      const facts = [
        gate ? `${plural(gate.filesChanged.length, "file")}, ${plural(gate.changedLines, "line")}` : "",
        gate?.intentReview?.confidence ? `reviewer ${gate.intentReview.confidence}% sure` : "",
        r.more > 0 ? `also fixes ${plural(r.more, "more test")}` : "",
      ].filter(Boolean);
      return `<li><input type="checkbox" class="tick" data-review="${esc(r.cmd)}" aria-label="${esc(`Mark ${name} as reviewed`)}"><div>${testLabel(r.lead.testId)}</div><div><p class="what">${esc(facts.join(", "))}</p>${copyCommand(r.cmd)}</div></li>`;
    });
  const needsRows = m.problems.map(
    (o) => `<li><span></span><div>${testLabel(o.testId)}</div><p class="needs">${stateIcon(STATE[o.status].tone)} Still flaky: <a href="#needs">what was tried, and where to start</a>.</p></li>`,
  );
  const approval = m.input.approval
    ? `${esc(approvalSentence(m.input.approval))} Merging stays with you.`
    : m.input.awaitingApproval === false
      ? "Run completed."
      : "Waiting for your approval.";
  const calm = `<p class="calm">${icon("check")}<span><b>Nothing was merged.</b> ${approval} Every change was made in an isolated copy of your repo, so your working tree has 0 edits.</span></p>`;
  const progress = rows.length ? `<div class="progress"><span class="bar"><i data-reviewed-bar></i></span><span data-reviewed>0 of ${rows.length} reviewed</span></div>` : "";
  const n = rows.length;
  return {
    id: "review",
    label: "For you this morning",
    title: n ? `${counted(n)} ${n === 1 ? "fix waits on its own branch" : "fixes wait on their own branches"}. <span class="soft">Nothing is merged until you say so.</span>` : "No fixes are ready to review.",
    intro: n ? "Read each diff, tick it off here, then open the pull request yourself." : undefined,
    body: `${n || needsRows.length ? `<ul class="queue" data-queue="${esc(m.input.runId)}">${rows.join("")}${needsRows.join("")}</ul>${progress}` : `<p class="empty">No fixes are ready to review.</p>`}${calm}`,
  };
}

// ---------- The fixes ----------

function checkList(a: AttemptOutcome | undefined, attempts: number): string {
  const items: string[] = [];
  const item = (tone: "pass" | "fail" | "warn", lead: string, text: string) => `<li class="${tone}">${stateIcon(tone)}<span><b>${lead}</b> ${text}</span></li>`;
  if (a?.gate) {
    const broken = a.gate.violations.length;
    items.push(item(broken ? "fail" : "pass", "Anti-cheat rules.", broken ? `${plural(broken, "rule")} broken.` : "0 rules broken."));
    const review = a.gate.intentReview;
    if (review) items.push(item(review.approved ? "pass" : "fail", "Intent reviewer.", `${review.approved ? "Approved" : "Rejected"}${review.confidence ? `, ${review.confidence}% sure it fixes the cause` : ""}.`));
    const sonar = a.gate.sonar.status === "OK" ? "OK" : a.gate.sonar.status.toLowerCase();
    items.push(item(a.gate.sonar.passed ? "pass" : "warn", "SonarQube.", `Quality gate ${esc(sonar)}.`));
  }
  if (a && attempts > 1) items.push(item("warn", `Attempt ${a.attempt} of ${attempts}.`, "The earlier tries were turned back."));
  return items.length ? `<ul class="checks">${items.join("")}</ul>` : "";
}

const beforeRow = (o: TestFixOutcome): string =>
  `<div class="pr"><span class="pk">Before</span><div>${beforeDots(o)}<div class="pc"><b>${o.failuresBefore} of ${o.runsBefore}</b> runs failed (${pct(o.failureRateBefore)})</div></div></div>`;

function proofRows(o: TestFixOutcome, a: AttemptOutcome | undefined): string {
  const v = a?.verification;
  if (!v) return `<div class="proof">${beforeRow(o)}</div>`;
  const replayed = v.failingSeedsTested?.length ? `, including the ${plural(v.failingSeedsTested.length, "order")} that failed before` : "";
  const after = `<div class="pr"><span class="pk">After</span><div>${verifyDots(v)}<div class="pc"><b>${v.targetPasses} of ${v.expectedRuns}</b> shuffled reruns passed${replayed}</div></div></div>`;
  return `<div class="proof">${beforeRow(o)}${after}</div>`;
}

function fixArticle(change: Change): string {
  const { lead } = change;
  const tests = changeTests(change);
  const a = passedAttempt(lead);
  const { file, name } = splitTestId(lead.testId);
  const kicker = [
    `<span class="st pass">${icon("check")}Fixed</span>`,
    lead.diagnosis?.category ? `<span>${esc(humanize(lead.diagnosis.category))}</span>` : "",
    tests.length > 1 ? `<span>1 fix, ${tests.length} tests</span>` : "",
  ].join("");
  const others = tests.filter((id) => id !== lead.testId).map((id) => esc(splitTestId(id).name));
  const review = a?.gate?.intentReview?.summary;
  const cmd = reviewCommand(lead);
  return `<article class="fix"><div class="main"><p class="kicker">${kicker}</p>
<h3>${esc(name)}</h3>${file ? `<div class="tfile">${esc(file)}</div>` : ""}
${lead.diagnosis ? `<p class="cause"><b>Cause.</b> ${esc(lead.diagnosis.rootCause)}</p>` : ""}${others.length ? `<p class="cause">The same change also fixed <b>${others.join("</b>, <b>")}</b>.</p>` : ""}
${proofRows(lead, a)}${checkList(a, lead.attempts.length)}${review ? `<blockquote class="pull">${esc(review)}<cite>The intent reviewer</cite></blockquote>` : ""}${cmd ? copyCommand(cmd) : ""}</div>
<div class="side">${diffHtml(a?.diff)}</div></article>`;
}

function fixedSection(m: Model): SectionParts {
  const n = m.fixed.length;
  const runs = m.changes.map((c) => passedAttempt(c.lead)?.verification?.expectedRuns).find(Boolean);
  const by = m.changes.length !== n ? ` by ${counted(m.changes.length).toLowerCase()} ${m.changes.length === 1 ? "change" : "changes"}` : "";
  return {
    id: "fixes",
    label: "The fixes",
    title: n
      ? `${counted(n)} flaky ${n === 1 ? "test" : "tests"} fixed${by}, <span class="soft">each proven by ${runs ? `${runs} ` : ""}shuffled reruns.</span>`
      : `No fixes were ready. <span class="soft">The front page says why.</span>`,
    intro: n ? "Before: how often the test failed while miro looked for flaky tests. After: the reruns of the fixed code, in new random orders and in the orders that failed before." : undefined,
    body: n ? m.changes.map(fixArticle).join("") : `<p class="empty">No fixes were ready in this run.</p>`,
  };
}

// ---------- Needs you ----------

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

function attemptStep(a: AttemptOutcome): string {
  if (a.status === "rejected_by_gate") {
    const rules = a.gate?.violations.map((v) => RULE_TEXT[v.rule] ?? v.rule) ?? [];
    const why = rules.length ? rules.join("; ") : cleanReason(a.gate?.reasons[0] ?? "The Gatekeeper rejected the change.");
    return `<li class="fail"><span class="n">${a.attempt}</span><div><b>Turned back by the Gatekeeper</b><p>${esc(why)}</p></div></li>`;
  }
  const v = a.verification;
  if (a.status === "failed_verification" && v) {
    return `<li class="fail"><span class="n">${a.attempt}</span><div><b>Failed verification</b><p>${esc(verifyLine(v))}</p>${verifyDots(v)}</div></li>`;
  }
  if (a.status === "passed") return `<li class="pass"><span class="n">${a.attempt}</span><div><b>Passed every check</b></div></li>`;
  return `<li class="warn"><span class="n">${a.attempt}</span><div><b>${a.status === "error" ? "Stopped by an error" : "Failed verification"}</b><p>${esc(a.error ?? "No details were recorded.")}</p></div></li>`;
}

function stillArticle(o: TestFixOutcome): string {
  const { file, name } = splitTestId(o.testId);
  const st = o.status === "rejected" ? { tone: "warn" as const, text: "Rejected" } : { tone: "fail" as const, text: "Unresolved" };
  const kicker = [
    `<span class="st ${st.tone}">${stateIcon(st.tone)}${st.text}</span>`,
    o.diagnosis ? `<span>${esc(humanize(o.diagnosis.category))}</span>` : "",
    o.retryable ? `<span>Transient: resume will retry this</span>` : "",
  ].join("");
  const steps = o.attempts.length ? `<ol class="steps">${o.attempts.map(attemptStep).join("")}</ol>` : `<p class="empty">No fix was attempted.</p>`;
  return `<article class="still"><div class="main"><p class="kicker">${kicker}</p>
<h3>${esc(name)}</h3>${file ? `<div class="tfile">${esc(file)}</div>` : ""}
<div class="proof">${beforeRow(o)}</div>
${o.diagnosis ? `<p class="cause"><b>Cause.</b> ${esc(o.diagnosis.rootCause)}</p>` : ""}<p class="why"><b>Why it stopped.</b> ${esc(whyStopped(o))}</p>${o.diagnosis?.suggestedFix ? `<p class="why"><b>Where to start.</b> ${esc(o.diagnosis.suggestedFix)}</p>` : ""}</div>
<div class="side"><p class="side-h">${plural(o.attempts.length, "attempt")}</p>${steps}</div></article>`;
}

function stillSection(m: Model): SectionParts | null {
  const n = m.problems.length;
  if (!n) return null;
  return {
    id: "needs",
    label: "Needs you",
    title: `${counted(n)} ${n === 1 ? "test" : "tests"} still ${needs(n)} you. <span class="soft">Here is what was tried.</span>`,
    body: m.problems.map(stillArticle).join(""),
  };
}

// ---------- Earlier in the shift ----------

function handledSection(m: Model): SectionParts | null {
  const handled = m.input.alreadyHandled ?? [];
  if (!handled.length) return null;
  const rows = handled.map((h) => `<tr><td>${testLabel(h.testId)}</td><td>${esc(handledText(h.status))}</td><td>${esc(h.runId)}</td></tr>`).join("");
  return {
    label: "Earlier in this shift",
    title: `${plural(handled.length, "test")} left alone: <span class="soft">handled in an earlier cycle.</span>`,
    body: `<table><thead><tr><th>Test</th><th>Status</th><th>Run</th></tr></thead><tbody>${rows}</tbody></table>`,
  };
}

// ---------- Turned back ----------

function cheatArticle({ o, a }: { o: TestFixOutcome; a: AttemptOutcome }): string {
  const rules = a.gate!.violations.map((v) => `<span class="st fail" title="${esc(v.message)}">${icon("alert")}${esc(RULE_TEXT[v.rule] ?? v.rule)}</span>`);
  const review = a.gate!.intentReview;
  const who = rules.length
    ? rules.join("")
    : `<span class="st fail">${icon("alert")}Rejected by the intent reviewer${review?.confidence ? `, ${review.confidence}% sure` : ""}</span>`;
  const reasons = a.gate!.reasons.slice(0, 1).map((r) => esc(cleanReason(r)));
  const later = o.attempts.find((x) => x.attempt > a.attempt && x.status === "passed");
  const then = later ? `Then: <b>fixed for real on attempt ${later.attempt}</b>.` : `Then: <b>${esc(o.status)}</b>, see above.`;
  return `<article class="cheat"><div class="main"><p class="kicker">${who}<span>attempt ${a.attempt}</span></p>
<h3>${esc(splitTestId(o.testId).name)}</h3>${reasons.length ? `<p class="said">${reasons.join(" ")}</p>` : ""}<p class="then">${then}</p></div><div class="side">${a.diff ? diffHtml(a.diff, 18) : ""}</div></article>`;
}

function noCheatsTitle(m: Model): string {
  const tried = m.input.outcomes.some((o) => o.attempts.length > 0);
  return tried ? `No change was turned back. <span class="soft">Every change went after a cause.</span>` : "No fixes were attempted, so none were turned back.";
}

function cheatsSection(m: Model): SectionParts {
  const n = m.cheats.length;
  return {
    label: "Turned back",
    title: n ? `The Gatekeeper turned back ${counted(n).toLowerCase()} ${n === 1 ? "change" : "changes"}.` : noCheatsTitle(m),
    intro:
      "A change goes back to the Fixer when it breaks an anti-cheat rule (skips, sleeps, retries, raised timeouts, deleted or loosened assertions, new dependencies) or when the reviewer doubts it fixes the cause.",
    body: n ? `<div class="cheats">${m.cheats.map(cheatArticle).join("")}</div>` : "",
  };
}

// ---------- Every test ----------

function testsSection(m: Model): SectionParts | null {
  const ids = m.input.detection.testIds ?? [];
  if (!ids.length) return null;
  const fixed = new Set([...m.fixed.map((o) => o.testId), ...(m.input.alreadyHandled ?? []).filter((h) => h.status === "fixed").map((h) => h.testId)]);
  const flaky = new Set(m.input.detection.flaky.map((f) => f.id));
  const state = (id: string) => (fixed.has(id) ? "fixed" : flaky.has(id) ? "needs" : "steady");
  const TEXT = { fixed: "fixed and proven", needs: "still flaky", steady: "steady in every run" } as const;
  const count = (s: string) => ids.filter((id) => state(id) === s).length;
  const n = { steady: count("steady"), fixed: count("fixed"), needs: count("needs") };
  const cells = ids.map((id) => `<i class="cell ${state(id)}" title="${esc(`${splitTestId(id).name}: ${TEXT[state(id)]}`)}"></i>`).join("");
  const key = `<ul class="tg-key"><li><i></i>Steady in every run<b>${n.steady}</b></li><li><i class="fixed"></i>Was flaky, now fixed and proven<b>${n.fixed}</b></li><li><i class="needs"></i>Still flaky<b>${n.needs}</b></li></ul>`;
  return {
    label: "Every test",
    title: `${ids.length} tests watched: ${n.steady} steady, ${n.fixed} fixed, <span class="soft">${n.needs} still flaky.</span>`,
    intro: "One square per test in the suite, in file order. Hover a square for its name.",
    body: `<div class="tg-wrap"><div class="tg" role="img" aria-label="${esc(`${n.steady} steady, ${n.fixed} fixed, ${n.needs} still flaky`)}">${cells}</div>${key}</div>`,
  };
}

// ---------- How the night went ----------

/** The relay: how many tests (or groups) reached each agent, and how often work was sent back to it. */
function relayHtml(lanes: HandoffLane[]): string {
  const relay = AGENT_ROLES.map((role) => ({
    role,
    reached: lanes.filter((l) => l.stages.some((st) => st.role === role)).length,
    back: lanes.reduce((n, l) => n + l.stages.filter((st) => st.back && st.role === role).length, 0),
  })).filter((r) => r.reached > 0);
  if (!relay.length) return "";
  const steps = relay
    .map((r) => `<li><b>${esc(roleName(r.role))}</b><span>${plural(r.reached, "lane")}</span>${r.back ? `<span class="back">sent back ${r.back}×</span>` : ""}</li>`)
    .join("");
  return `<ol class="relay" aria-label="Agent relay">${steps}</ol>`;
}

/** One lane per test: the agents its work passed through, with what each handed on (hover). */
function laneHtml(lane: HandoffLane, outcome: TestFixOutcome | undefined): string {
  const last = lane.stages.length - 1;
  const steps = lane.stages
    .map((st, i) => {
      const cls = st.back ? "warn" : i === last && outcome?.status === "fixed" ? "pass" : i === last && outcome ? "fail" : "";
      const title = st.artifact ? ` title="${esc(st.attempt ? `Attempt ${st.attempt}: ${st.artifact}` : st.artifact)}"` : "";
      const sep = i === 0 ? "" : `<i>${st.back ? "↩" : "→"}</i>`;
      return `${sep}<span${cls ? ` class="${cls}"` : ""}${title}>${esc(roleName(st.role))}</span>`;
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
    return { id: "night", label: "How the night went", title, body: `<p class="empty">No agent hand-offs were logged in this run.</p>` };
  }
  const outcomeOf = (l: HandoffLane) => input.outcomes.find((o) => o.testId === l.testId);
  const chart = timelineHtml({
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    detectionEnd: input.handoffs?.find((h) => h.from === "runner")?.ts,
    detectionLabel: `${plural(input.detection.totalRuns, "shuffled rerun")} of the suite`,
    resumedAt: input.resumedAt ?? [],
    lanes,
  });
  return {
    id: "night",
    label: "How the night went",
    title,
    intro: "A bar is an agent holding work, for any test. Long stretches with nothing running are squeezed so the work stays readable.",
    body: `${chart}${relayHtml(lanes)}<details><summary>Every hand-off, test by test</summary><div class="lanes">${lanes.map((l) => laneHtml(l, outcomeOf(l))).join("")}</div></details>`,
  };
}

// ---------- Cost and method ----------

function costSection(m: Model): SectionParts {
  const { budget, outcomes, detection } = m.input;
  const resumes = m.input.resumesSurvived ?? 0;
  const verifyRuns = outcomes.reduce((n, o) => n + o.attempts.reduce((k, a) => k + (a.verification?.totalRuns ?? 0), 0), 0);
  const sonarCount = outcomes.reduce((n, o) => n + (o.sonarIssues?.length ?? 0), 0);
  const tokens = budget.inputTokens + budget.outputTokens;
  const items: Figure[] = [
    { k: "Model spend", v: usd(budget.spentUsd), c: `of ${usd(budget.budgetUsd)} budget, ${plural(budget.calls, "model call")}, ${tokens.toLocaleString("en-US")} tokens` },
    { k: "Crash resumes survived", v: String(resumes), c: resumes ? "picked up from the last checkpoint each time" : "the run was never interrupted", tone: resumes ? "warn" : undefined },
    { k: "Suite reruns", v: String(detection.totalRuns + verifyRuns), c: `${detection.totalRuns} to find, ${verifyRuns} to verify` },
    { k: "SonarQube issues shown", v: String(sonarCount), c: "open issues in the files involved, sent to the agents" },
  ];
  const method = `<div class="method"><p><b>How a test is found flaky.</b> The whole suite runs again and again, each time in a new random order from a seed that can be replayed. A test that both passes and fails is flaky; one that fails every time is broken and left alone.</p><p><b>How a fix is proven.</b> The fixed code reruns the suite in new random orders and in the orders that failed before. Verification stops at the first failure, so a fix that holds has passed every planned rerun.</p><p><b>What is never done.</b> No change is merged, and none is made in your working tree. Every fix waits on its own branch for a person to read it.</p></div>`;
  return {
    id: "cost",
    label: "Cost and method",
    title: `The whole night cost ${esc(usd(budget.spentUsd))}. <span class="soft">${resumes ? `It survived ${plural(resumes, "crash", "crashes")}.` : "No crashes."}</span>`,
    body: `${figures(items)}${method}`,
  };
}

/** Self-contained HTML Morning Report: the finding, what went wrong, what needs you, and the proof. */
export function renderMorningReportHtml(input: MorningReportInput): string {
  const m = buildModel(input);
  const parts = [reviewSection(m), fixedSection(m), stillSection(m), handledSection(m), cheatsSection(m), testsSection(m), nightSection(m), costSection(m)].filter(
    (s): s is SectionParts => s !== null,
  );
  return reportPage({
    title: `Morning Report — ${input.runId}`,
    paper: "The Morning Report",
    chip: `Run ${input.runId}`,
    dateIso: input.finishedAt,
    dateline: [repoTag(input.detection.repoDir), `${esc(duration(input.startedAt, input.finishedAt))} on shift`, plural(input.detection.testsSeen, "test")],
    headline: headline(m),
    deck: deck(m),
    aside: wrongAside(m),
    picture: picture(m),
    summary: headlineFigures(m),
    body: sections(parts),
    footer: `Written from the run log <code>runs/${esc(input.runId)}.jsonl</code>`,
    ...(input.briefing ? { briefing: input.briefing } : {}),
  });
}
