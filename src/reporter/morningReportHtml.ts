import { AGENT_ROLES, handoffLanes, type HandoffLane } from "../tools/handoff.ts";
import { groupHeadline, groupedRootCauses, handledText, impactFigures, type ImpactFigure, type MorningReportInput, type TestFixOutcome } from "./morningReport.ts";

export const esc = (v: unknown): string =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const pct = (r: number) => `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`;

function duration(a: string, b: string): string {
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

/** One lane per test: the agents its work passed through, with what each handed on (hover). */
function laneHtml(lane: HandoffLane, outcome: TestFixOutcome | undefined): string {
  const last = lane.stages.length - 1;
  const steps = lane.stages
    .map((st, i) => {
      const cls = st.back ? "warn" : i === last && outcome?.status === "fixed" ? "fixed" : i === last && outcome ? "bad" : "";
      const title = st.artifact ? ` title="${esc(st.attempt ? `Attempt ${st.attempt}: ${st.artifact}` : st.artifact)}"` : "";
      const sep = i === 0 ? "" : `<i>${st.back ? "↩" : "→"}</i>`;
      return `${sep}<span class="tag ${cls}"${title}>${esc(roleName(st.role))}</span>`;
    })
    .join("");
  const more = lane.groupId && outcome?.group ? ` + ${outcome.group.members.length - 1} more (same root cause)` : "";
  return `<div class="lane"><div class="l">${esc((lane.testId ?? lane.groupId ?? "run") + more)}</div><div class="flow">${steps}</div></div>`;
}

/** The command a human runs to look at a fix. Never a merge: Night Shift merges nothing. */
export function reviewCommand(o: TestFixOutcome): string | undefined {
  if (o.status !== "fixed") return undefined;
  if (o.pr?.number) return `gh pr checkout ${o.pr.number}`;
  const branch = o.pr?.branchName ?? o.attempts.find((a) => a.status === "passed")?.branchName;
  return branch ? `git diff main...${branch}` : undefined;
}

export const REPORT_CSS = `
:root{--ink:#171717;--ink-2:#444446;--ink-3:#78787a;--line:#ebebeb;--surface:#f7f7f7;--g:56px}
*{box-sizing:border-box}body{margin:0;background:#fff;color:var(--ink);font:14px/1.6 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
main{padding:56px 16px 96px}
.card{margin:0 auto;max-width:760px;overflow:hidden;border-radius:20px;background:var(--surface);box-shadow:0 0 0 1px rgb(0 0 0/.055),0 1px 2px rgb(0 0 0/.03),0 6px 16px -8px rgb(0 0 0/.06)}
.hero{position:relative;border-bottom:1px solid var(--line);padding-bottom:34px}
.bg{position:absolute;inset:0 0 auto 0;height:340px;background:radial-gradient(58% 70px at 50% 262px,#fff 0,rgb(255 255 255/.85) 45%,rgb(255 255 255/0) 100%),radial-gradient(52% 36px at 50% 212px,rgb(236 232 255/.9) 0,rgb(236 232 255/0) 100%),radial-gradient(48% 64px at 50% 128px,rgb(48 116 255/.85) 0,rgb(48 116 255/0) 100%),linear-gradient(180deg,#060e21 0,#060e21 47px,#0a1d47 52px,#082866 69px,#08368c 86px,#0b43b3 103px,#0c50da 120px,#2665e6 138px,#497dea 155px,#6a93eb 172px,#92b0ee 189px,#bdcff7 207px,#e6ecf8 224px,#fbfbf9 241px,#f9f9f9 258px,#f7f7f7 300px)}
.guides{position:absolute;inset:0 0 auto 0;height:250px;background:linear-gradient(rgb(255 255 255/.075),rgb(255 255 255/.075)) 0 47.5px/100% 1px no-repeat,linear-gradient(rgb(255 255 255/.07),rgb(255 255 255/.07)) 35px 0/1px 100% no-repeat,linear-gradient(rgb(255 255 255/.07),rgb(255 255 255/.07)) calc(100% - 35px) 0/1px 100% no-repeat;-webkit-mask-image:linear-gradient(180deg,#000 0,#000 140px,transparent 235px);mask-image:linear-gradient(180deg,#000 0,#000 140px,transparent 235px)}
.top{position:relative;height:48px;display:flex;align-items:center;justify-content:space-between;padding:0 35px 0 var(--g);color:#fff}
.brand{font-family:Figtree,Inter,sans-serif;font-size:19.5px;font-weight:600;letter-spacing:-.02em;margin-top:2px}
.top small{font-size:11px;color:rgb(255 255 255/.7)}
.hb{position:relative;padding:0 var(--g)}
h1{margin:44px 0 0;font-size:28px;line-height:31.3px;font-weight:400;letter-spacing:-.041em;color:#fff}
h1 em{display:block;font-style:normal;color:#b9dbff}
.lede{margin:86px 0 0;font-size:15px;line-height:22.7px}
.sub{margin:12px 0 0;font-size:14px;color:var(--ink-2)}
section{padding:40px var(--g) 4px}
h2{margin:0;font-size:20px;line-height:26px;font-weight:400;letter-spacing:-.014em;color:#1c1c1e}
.eyebrow{margin:0 0 6px;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3);font-weight:500}
.panel{background:#fff;border-radius:14px;padding:18px 22px;margin-top:18px;box-shadow:0 0 0 1px rgb(0 0 0/.025),0 1px 3px rgb(0 0 0/.05),0 4px 12px -2px rgb(0 0 0/.05)}
.stats{display:grid;grid-template-columns:1fr 1px 1fr;margin-top:18px;border-radius:14px;background:#fff;box-shadow:0 0 0 1px rgb(0 0 0/.025),0 1px 3px rgb(0 0 0/.05),0 4px 12px -2px rgb(0 0 0/.05)}
.stats>div{padding:18px 22px}.stats hr{border:0;background:#ececec;margin:20px 0}
.n{font-size:28px;line-height:36px;font-weight:450;letter-spacing:-.011em;color:#1c1c1e}.l{font-size:14px;color:#3b3a3f;letter-spacing:-.01em}.l2{font-size:10.5px;color:#727274;margin-top:4px}
.safe{display:flex;gap:10px;align-items:flex-start;margin-top:18px;padding:14px 18px;border-radius:12px;background:#e9f6f0;color:#146c43;font-size:12.5px}
.safe b{font-weight:600}
table{width:100%;border-collapse:collapse;font-size:12px;margin-top:4px}
th{text-align:left;font-weight:500;color:#727274;font-size:10.5px;letter-spacing:.04em;text-transform:uppercase;padding:0 12px 6px 0}
td{padding:9px 12px 9px 0;border-top:1px solid #f0f0f0;vertical-align:top;overflow-wrap:anywhere}
.tag{display:inline-block;white-space:nowrap;font-size:10.5px;font-weight:500;padding:2px 8px;border-radius:99px;background:#eef1f6;color:#3b3a3f}
.tag.fixed{background:#e3f5ec;color:#146c43}.tag.bad{background:#fdeceb;color:#b3261e}.tag.warn{background:#fff4d6;color:#8a5a00}
.cmd{display:flex;gap:10px;align-items:center;margin-top:8px}
code{font:11.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:#0b1020;color:#dbe4ff;padding:7px 11px;border-radius:8px;flex:1;overflow-x:auto;white-space:nowrap}
button{height:30px;padding:0 12px;border:0;border-radius:6px;background:#fff;font:500 11.5px Inter,sans-serif;color:#1d1d1f;cursor:pointer;box-shadow:0 0 0 1px rgb(0 0 0/.075),0 1px 2px rgb(0 0 0/.04)}
button:hover{box-shadow:0 0 0 1px rgb(0 0 0/.14),0 2px 4px rgb(0 0 0/.07)}
.fail h3{margin:0;font-size:13px;font-weight:500;overflow-wrap:anywhere}.fail p{margin:6px 0 0;font-size:12px;color:var(--ink-2)}
.fail+.fail{margin-top:14px;padding-top:14px;border-top:1px solid #f0f0f0}
.empty{font-size:13px;color:var(--ink-3)}
.stats.three{grid-template-columns:1fr 1px 1fr 1px 1fr}
.relay{margin-top:16px}.relay .k{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3);font-weight:500}.relay a{font-size:11px;color:var(--ink-3)}
.wrong{margin:0;padding:0;list-style:none}.wrong li{display:flex;gap:10px;align-items:baseline;font-size:12.5px;line-height:18px}.wrong li+li{margin-top:8px}
.note{margin:10px 0 0;font-size:11px;line-height:16px;color:var(--ink-3)}
.lane+.lane{margin-top:12px;padding-top:12px;border-top:1px solid #f0f0f0}.lane .l{font-size:12.5px;overflow-wrap:anywhere}
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:6px}.flow i{font-style:normal;font-size:11px;color:var(--ink-3)}
footer{margin-top:40px;border-top:1px solid #e9e9e9;background:#fff;padding:26px var(--g);font-size:11px;color:#86868a;line-height:16px}
@media(max-width:640px){:root{--g:22px}main{padding:24px 12px 48px}h1{font-size:24px;line-height:28px}.lede{margin-top:70px}.stats,.stats.three{grid-template-columns:1fr}.stats hr{display:none}}
@media print{.cmd button{display:none}main{padding:0}.card{box-shadow:none}}
`;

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
  return `<div class="relay"><span class="k">Agent relay</span> <a href="#handoffs">every hand-off ↓</a><div class="flow">${steps}</div></div>`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clock = (iso: string) => `${iso.slice(11, 16)} UTC`;

type WrongItem = { tag: "bad" | "warn"; label: string; text: string };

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
    const at = input.resumedAt?.length ? ` (resumed at ${input.resumedAt.map(clock).join(", ")})` : "";
    items.push({ tag: "warn", label: "crash", text: `The run was killed and resumed ${plural(resumes, "time")}${at}. Each resume picked up from the last saved checkpoint.` });
  }
  if (regressions.length) items.push({ tag: "bad", label: "regressed", text: `${plural(regressions.length, "verified fix", "verified fixes")} stopped holding on newer code.` });
  if (transient.length) items.push({ tag: "warn", label: "transient", text: `${plural(transient.length, "test")} hit a transient error (network, provider or key). Resume will retry them.` });
  if (unresolved.length) items.push({ tag: "bad", label: "unresolved", text: `${plural(unresolved.length, "test")} stayed unresolved after every attempt.` });
  if (rejected.length) items.push({ tag: "bad", label: "rejected", text: `${plural(rejected.length, "test")} had every fix rejected by the Gatekeeper.` });
  if (budget.spentUsd >= budget.budgetUsd) items.push({ tag: "bad", label: "budget", text: `The model budget ran out ($${budget.spentUsd.toFixed(2)} of $${budget.budgetUsd.toFixed(2)}).` });
  if (detection.alwaysFailing.length) items.push({ tag: "warn", label: "broken", text: `${plural(detection.alwaysFailing.length, "test")} failed on every run: broken, not flaky, so left alone.` });
  return items;
}

/** Self-contained HTML Morning Report: one headline number, what needs you, and what went wrong. */
export function renderMorningReportHtml(input: MorningReportInput): string {
  const { outcomes, detection } = input;
  const fixed = outcomes.filter((o) => o.status === "fixed");
  const rejected = outcomes.filter((o) => o.status === "rejected");
  const unresolved = outcomes.filter((o) => o.status === "unresolved");
  const problems = [...rejected, ...unresolved];
  const cheats = outcomes.flatMap((o) =>
    o.attempts.filter((a) => a.status === "rejected_by_gate" && a.gate).map((a) => ({ o, a, rules: a.gate!.violations.map((v) => v.rule) })),
  );
  const commands = fixed.map((o) => ({ o, cmd: reviewCommand(o) })).filter((x): x is { o: TestFixOutcome; cmd: string } => Boolean(x.cmd));
  const handled = input.alreadyHandled ?? [];
  // Tests an earlier shift cycle handled are not this run's work.
  const total = detection.flaky.length - handled.length;

  const headline =
    total === 0 && handled.length > 0
      ? { n: "No new flaky tests", l: "this cycle; earlier ones are listed below" }
      : total === 0
      ? { n: "No flaky tests", l: "found in this run" }
      : { n: `${fixed.length} of ${total}`, l: "flaky tests fixed and proven" };

  const fixedRows = fixed
    .map((o) => {
      const a = o.attempts.find((x) => x.status === "passed");
      const v = a?.verification;
      return `<tr><td>${esc(o.testId)}</td><td><span class="tag">${esc(o.diagnosis?.category ?? "unknown")}</span></td><td>${pct(o.failureRateBefore)}<br><span class="l2">${o.failuresBefore}/${o.runsBefore} runs</span></td><td><b>${v ? `${v.targetPasses}/${v.expectedRuns}` : "verified"}</b><br><span class="l2">shuffled reruns</span></td><td>${a?.gate ? `<span class="tag fixed">Gate ${esc(a.gate.sonar.status)}</span>` : ""}</td></tr>`;
    })
    .join("");

  const problemHtml = problems
    .map(
      (o) =>
        `<div class="fail"><h3>${esc(o.testId)} <span class="tag ${o.status === "rejected" ? "warn" : "bad"}">${esc(o.status)}</span></h3><p>${pct(o.failureRateBefore)} failure rate (${o.failuresBefore}/${o.runsBefore}).${o.diagnosis ? ` Diagnosed as <b>${esc(o.diagnosis.category)}</b>: ${esc(o.diagnosis.rootCause)}` : ""}</p><p><b>Why it stopped:</b> ${esc(o.finalReason)}${o.retryable ? " <em>(transient: resume will retry this)</em>" : ""}</p></div>`,
    )
    .join("");

  const cheatHtml = cheats
    .map(({ o, a, rules }) => `<tr><td>${esc(o.testId)}</td><td>#${a.attempt}</td><td>${rules.map((r) => `<span class="tag bad">${esc(r)}</span>`).join(" ")}</td><td>${o.status === "fixed" ? "Yes" : "No"}</td></tr>`)
    .join("");

  const lanes = handoffLanes(input.handoffs ?? []);
  const handoffCount = input.handoffs?.length ?? 0;
  const sentBack = lanes.reduce((n, l) => n + l.stages.filter((st) => st.back).length, 0);
  const laneHtmlAll = lanes.map((l) => laneHtml(l, outcomes.find((o) => o.testId === l.testId))).join("");

  const grouped = groupedRootCauses(outcomes);
  const groupedHtml = grouped
    .map(
      (g) =>
        `<div class="fail"><h3>${esc(groupHeadline(g))} <span class="tag ${g.status === "fixed" ? "fixed" : "bad"}">${esc(g.category ?? g.status)}</span></h3>${g.members.map((m) => `<p>${esc(m)}</p>`).join("")}${g.status === "fixed" ? "" : `<p><b>Why it stopped:</b> ${esc(g.finalReason)}</p>`}</div>`,
    )
    .join("");

  const figure = (f: ImpactFigure) =>
    `<div><div class="n">${esc(f.value)}</div><div class="l">${esc(f.label)}</div>${f.detail ? `<div class="l2">${esc(f.detail)}</div>` : ""}</div>`;
  const impact = input.impact && total > 0 ? impactFigures(input.impact) : null;
  const groupedFixed = grouped.filter((g) => g.status === "fixed").map(groupHeadline);
  const fixedFigure: ImpactFigure = {
    value: `${fixed.length} fixed`,
    label: "passed the Gatekeeper and every verification rerun",
    detail: groupedFixed.join(" · "),
  };
  const needsFigure: ImpactFigure = {
    value: `${problems.length} need${problems.length === 1 ? "s" : ""} you`,
    label: `${rejected.length} rejected, ${unresolved.length} unresolved`,
    detail: "",
  };
  const headlineStats = impact
    ? `<div class="stats three">${figure(impact.time)}<hr>${figure(fixedFigure)}<hr>${figure(needsFigure)}</div>
<p class="note"><b>${esc(impact.builds.value)}</b> ${esc(impact.builds.label)} · ${esc(impact.builds.detail)}. ${esc(input.impact!.assumptions)}</p>`
    : `<div class="stats">${figure(fixedFigure)}<hr>${figure(needsFigure)}</div>`;

  const wrong = wrongItems(input);
  const wrongHtml = wrong.length
    ? `<ul class="wrong">${wrong.map((w) => `<li><span class="tag ${w.tag}">${esc(w.label)}</span><span>${esc(w.text)}</span></li>`).join("")}</ul>`
    : `<div class="empty">Nothing went wrong in this run.</div>`;

  const regressionHtml = (input.regressions ?? [])
    .map((r) => `<div class="fail"><h3>${esc(r.testId)} <span class="tag bad">regressed</span></h3><p>${esc(r.reason)} Fixed in ${esc(r.fixedIn)}.</p></div>`)
    .join("");
  const handledHtml = handled.map((h) => `<tr><td>${esc(h.testId)}</td><td>${esc(handledText(h.status))}</td><td>${esc(h.runId)}</td></tr>`).join("");

  const sonarCount = outcomes.reduce((n, o) => n + (o.sonarIssues?.length ?? 0), 0);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Morning Report — ${esc(input.runId)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@600&family=Inter:opsz,wght@14..32,100..900&display=swap">
<style>${REPORT_CSS}</style></head>
<body><main><article class="card">
<div class="hero"><div class="bg"></div><div class="guides"></div>
<div class="top"><span class="brand">miro</span><small>${esc(input.runId)}</small></div>
<div class="hb"><h1>Good morning.<em>Here is what the night shift did.</em></h1>
<p class="lede">${detection.flaky.length} flaky test${detection.flaky.length === 1 ? "" : "s"}${handled.length ? ` (${handled.length} handled in an earlier cycle)` : ""} found in <b>${esc(detection.repoDir)}</b> across ${detection.totalRuns} shuffled reruns, over ${esc(duration(input.startedAt, input.finishedAt))}.</p>
<p class="sub">This page lists what worked and also what did not.</p></div></div>

<section><p class="eyebrow">The headline</p><h2>${esc(headline.n)} ${esc(headline.l)}</h2>
${headlineStats}
${relayHtml(lanes)}
<div class="safe"><span>●</span><span><b>Nothing was merged.</b> ${input.awaitingApproval === false ? "Run completed." : "Waiting for your approval."} Every change was made in an isolated copy of your repo, so your working tree has 0 edits.</span></div></section>

<section><p class="eyebrow">What went wrong</p><h2>${wrong.length ? `${plural(wrong.length, "thing")} went wrong` : "Nothing went wrong"}</h2>
<div class="panel">${wrongHtml}</div>
${problems.length ? `<h2 style="margin-top:28px">Rejected and unresolved (${problems.length})</h2><div class="panel">${problemHtml}</div>` : ""}
${regressionHtml ? `<h2 style="margin-top:28px">Regressed since last fix (${input.regressions!.length})</h2><div class="panel">${regressionHtml}</div>` : ""}</section>

<section><p class="eyebrow">Needs you first</p><h2>Review the fixes</h2>
${commands.length ? commands.map(({ o, cmd }) => `<div class="panel"><div class="l">${esc(o.testId)}</div><div class="cmd"><code>${esc(cmd)}</code><button type="button" data-copy="${esc(cmd)}">Copy</button></div></div>`).join("") : `<div class="panel empty">No fixes are ready to review.</div>`}</section>

<section><p class="eyebrow">What worked</p><h2>Fixed and proven (${fixed.length})</h2>
<div class="panel">${fixed.length ? `<table><thead><tr><th>Test</th><th>Cause</th><th>Before</th><th>After</th><th>Gate</th></tr></thead><tbody>${fixedRows}</tbody></table>` : `<div class="empty">No fixes were ready in this run.</div>`}</div></section>

${grouped.length ? `<section><p class="eyebrow">Grouped root causes</p><h2>${grouped.length} shared root cause${grouped.length === 1 ? "" : "s"}, each diagnosed and fixed once</h2>
<div class="panel">${groupedHtml}</div></section>

` : ""}${handled.length ? `
<section><p class="eyebrow">Earlier in this shift</p><h2>Left alone: handled in an earlier cycle (${handled.length})</h2>
<div class="panel"><table><thead><tr><th>Test</th><th>Status</th><th>Run</th></tr></thead><tbody>${handledHtml}</tbody></table></div></section>` : ""}

<section><p class="eyebrow">Cheats blocked</p><h2>${cheats.length} fix${cheats.length === 1 ? "" : "es"} rejected for hiding the problem</h2>
<div class="panel">${cheats.length ? `<table><thead><tr><th>Test</th><th>Attempt</th><th>Rules broken</th><th>Recovered</th></tr></thead><tbody>${cheatHtml}</tbody></table>` : `<div class="empty">No cheat fixes were attempted.</div>`}</div></section>

<section id="handoffs"><p class="eyebrow">How the agents worked</p><h2>${handoffCount} hand-off${handoffCount === 1 ? "" : "s"}, ${sentBack} sent back for another try</h2>
<div class="panel">${lanes.length ? laneHtmlAll : `<div class="empty">No agent hand-offs were logged in this run.</div>`}</div></section>

<section><p class="eyebrow">The shift in numbers</p><h2>Cost and resilience</h2>
<div class="stats"><div><div class="n">$${input.budget.spentUsd.toFixed(2)}</div><div class="l">of $${input.budget.budgetUsd.toFixed(2)} budget</div><div class="l2">${input.budget.calls} model calls</div></div><hr>
<div><div class="n">${input.resumesSurvived ?? 0}</div><div class="l">crash resume${(input.resumesSurvived ?? 0) === 1 ? "" : "s"} survived</div><div class="l2">${sonarCount} SonarQube issue${sonarCount === 1 ? "" : "s"} shown to the agents</div></div></div></section>

<footer>Miro · Night Shift. Run log: <code style="display:inline;padding:2px 6px">runs/${esc(input.runId)}.jsonl</code></footer>
</article></main>
<script>document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;navigator.clipboard.writeText(b.getAttribute("data-copy")).then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500)})})</script>
</body></html>
`;
}
