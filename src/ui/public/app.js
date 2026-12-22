/* miro app: vanilla JS, no build step. All text goes through textContent, never innerHTML. */

/** Display names of the test frameworks (src/tools/runners.ts). */
const RUNNER_LABELS = { vitest: "Vitest", jest: "Jest", pytest: "pytest", go: "Go test", maven: "JUnit 5 (Maven)" };
const MODE_NAMES = { shift: "Overnight shift", hunt: "Full hunt", detect: "Find flaky tests" };
const STATE_NAMES = { running: "Running", finished: "Finished", stopped: "Stopped, can resume" };
const STATE_DOTS = { running: "live", finished: "ok", stopped: "warn" };
const OUTCOME_NAMES = { fixed: "Fixed", rejected: "Rejected", unresolved: "Unresolved" };
const CYCLE_TAGS = { done: "fixed", failed: "rejected" };
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  arrow: ["M2.5 8h11", "M9 3.5 13.5 8 9 12.5"],
  check: ["M3.5 8.5 6.5 11.5 12.5 4.5"],
  alert: ["M8 1.9 14.6 13.6H1.4Z", "M8 6.3v3.2", "M8 11.4v.2"],
};

const $ = (sel) => document.querySelector(sel);
const state = { repos: [], runs: [], services: [], defaultFixer: "omega", open: new Set(), opts: {}, reports: {}, logs: {}, bars: {}, confirm: null };
/** Set by the inline script in index.html: "js" animates, "no-motion" means the reader asked for reduced motion. */
const motion = document.documentElement.classList.contains("js");

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...kids);
  return el;
}

const icon = (name) => svg("svg", { viewBox: "0 0 16 16", class: "i", "aria-hidden": "true" }, ...ICONS[name].map((d) => svg("path", { d })));

/** The repo drawn as a small office tower, like the hero scene: windows lit after a finished run, flickering during one. */
function tower(mood) {
  const windows = [];
  for (let k = 0; k < 12; k++) {
    const on = mood === "lit" || (mood === "part" && k % 3 !== 1);
    windows.push(svg("rect", { class: on ? "win on" : "win", x: 12.3 + (k % 3) * 5.9, y: 9.5 + Math.floor(k / 3) * 6, width: 3.6, height: 3.8, rx: 0.6, style: `--k:${(k * 5) % 12}` }));
  }
  return svg("svg", { viewBox: "0 0 40 40", class: `tower ${mood}`, "aria-hidden": "true" },
    svg("rect", { class: "base", x: 4, y: 35.6, width: 32, height: 1.6, rx: 0.8 }),
    svg("rect", { class: "body", x: 10, y: 6, width: 20, height: 30, rx: 2 }),
    svg("rect", { class: "door", x: 18.2, y: 31.6, width: 3.6, height: 4.4, rx: 0.6 }),
    ...windows);
}

async function api(path, method = "GET", body) {
  let payload;
  if (body) payload = JSON.stringify(body);
  else if (method !== "GET") payload = "{}";
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: payload });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const pct = (r) => `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const roleName = (r) => r.charAt(0).toUpperCase() + r.slice(1);
const shortId = (id) => id.split("::").pop() ?? id;

function ciTime(hours) {
  const mins = Math.round(hours * 60);
  if (mins < 1) return "< 1 min";
  return hours < 1 ? `≈ ${mins} min` : `≈ ${hours.toFixed(1)} h`;
}

function nameList(names) {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "test/a.test.ts::adds a book" becomes the test's name over its file. */
function testCell(id, extra) {
  const at = id.indexOf("::");
  const file = at < 0 ? "" : id.slice(0, at);
  return [h("span", { class: "t-name" }, at < 0 ? id : id.slice(at + 2), extra), file && h("code", { class: "t-file" }, file)];
}

// ---------- Motion helpers. The run list is rebuilt on every refresh (every 3 s during a run). ----------

const seen = new Set();
/** True the first time a key is drawn, so an entrance plays once and not on every refresh. */
function fresh(key) {
  if (seen.has(key)) return false;
  seen.add(key);
  return motion;
}

/** Keeps an endless animation in step across refreshes, so a rebuilt element does not restart it. */
const phase = (ms) => `--phase:-${Date.now() % ms}ms`;

function growWidth(el, from, to) {
  el.style.width = `${from}%`;
  if (from === to) return;
  requestAnimationFrame(() => requestAnimationFrame(() => { el.style.width = `${to}%`; }));
}

/** A progress bar that grows from where it stood at the last refresh. */
function bar(key, done, label) {
  const fill = h("i");
  growWidth(fill, state.bars[key] ?? (motion ? 0 : done), done);
  state.bars[key] = done;
  return h("div", { class: "bar", role: "progressbar", "aria-label": label, "aria-valuenow": done, "aria-valuemin": 0, "aria-valuemax": 100 }, fill);
}

function countUp(el, to) {
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 900);
    el.textContent = String(Math.round(to * (1 - (1 - k) ** 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  el.textContent = "0";
  requestAnimationFrame(step);
}

/** A whole number that counts up the first time it is shown. */
function counter(n, key) {
  const el = h("span", {}, String(n));
  if (n > 0 && fresh(key)) countUp(el, n);
  return el;
}

const revealer = motion && "IntersectionObserver" in globalThis
  ? new IntersectionObserver((entries, obs) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("in");
        obs.unobserve(e.target);
      }
    }, { rootMargin: "0px 0px -8% 0px" })
  : null;

function reveal(root) {
  for (const el of root.querySelectorAll("[data-reveal]:not(.in), [data-watch]:not(.in)")) {
    if (revealer) revealer.observe(el);
    else el.classList.add("in");
  }
}

let toastTimer = 0;
/** A short message at the bottom of the screen, also read out by screen readers. */
function notify(text, tone = "ok") {
  const t = $("#toast");
  t.textContent = text;
  t.className = `toast ${tone} show`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 5000);
}

// ---------- Tonight's steps ----------

let servicesSig = "";
function renderServices() {
  const sig = JSON.stringify(state.services);
  if (sig === servicesSig) return;
  servicesSig = sig;
  const list = $("#service-list");
  list.replaceChildren(...state.services.map((s) =>
    h("li", { class: `step ${s.ready ? "ok" : "todo"}`, "data-reveal": "" },
      h("span", { class: "node", "aria-hidden": "true" }),
      h("div", { class: "step-main" }, h("h3", {}, s.name), h("p", { class: "tg" }, s.tagline), h("p", { class: "d" }, s.description)),
      h("div", { class: "step-side" },
        h("p", { class: "state" }, icon(s.ready ? "check" : "alert"), h("span", {}, s.readiness)),
        h("p", { class: "by" }, `Powered by ${s.powered}`)))));
  reveal(list);
  showReadiness();
}

/** The hero's status line and the stations of the night drawing say which steps still need setup. */
function showReadiness() {
  const todo = state.services.filter((s) => !s.ready);
  const total = WORDS[state.services.length] ?? String(state.services.length);
  const ready = WORDS[state.services.length - todo.length] ?? String(state.services.length - todo.length);
  const pill = $("[data-ready]");
  if (pill) {
    pill.classList.toggle("ok", todo.length === 0);
    pill.classList.toggle("todo", todo.length > 0);
    $("[data-ready-text]").textContent = todo.length === 0
      ? `All ${total} steps ready for tonight`
      : `${ready.charAt(0).toUpperCase()}${ready.slice(1)} of ${total} steps ready. ${nameList(todo.map((s) => s.name))} ${todo.length === 1 ? "needs" : "need"} setup.`;
  }
  for (const g of document.querySelectorAll("[data-step]")) {
    const s = state.services.find((x) => x.id === g.dataset.step);
    g.classList.toggle("todo", Boolean(s && !s.ready));
  }
  $("[data-tonight-cap]").textContent = todo.length === 0
    ? "Six steps, each saved as it finishes."
    : `Amber: ${nameList(todo.map((s) => s.name))} ${todo.length === 1 ? "needs" : "need"} setup before tonight.`;
}

// ---------- Runs ----------

function runTop(run) {
  const id = run.runId;
  return h("div", { class: "run-top" },
    h("p", { class: "chip" },
      h("i", { class: `dot ${STATE_DOTS[run.state] ?? ""}`, style: phase(1600) }),
      h("b", {}, STATE_NAMES[run.state] ?? run.state),
      h("span", {}, MODE_NAMES[run.mode] ?? run.mode),
      h("code", {}, id)),
    h("div", { class: "actions" },
      run.state === "running" && h("button", { class: "btn-outline danger", type: "button", onclick: () => act(`/api/runs/${id}/stop`, "POST", "Stopping the run. It can resume from its last checkpoint.") }, "Stop"),
      run.state === "stopped" && h("button", { class: "btn-outline", type: "button", onclick: () => act(`/api/runs/${id}/resume`, "POST", "Resuming from the last checkpoint.") }, "Resume"),
      run.approval?.waiting && h("button", {
        class: "btn-outline accent",
        type: "button",
        onclick: () => confirm("Approve the verified fixes? Nothing is merged: each pull request gets a note, and merging stays with you.")
          && act(`/api/runs/${id}/approve`, "POST", "Approving. The report will say so in a moment."),
      }, "Approve fixes"),
      run.approval?.decided && h("span", { class: "approved-note" }, run.approval.sentence),
      run.hasReport && h("a", { class: "btn-outline accent", href: `/api/runs/${id}/report.html`, target: "_blank", rel: "noopener" }, run.mode === "shift" ? "Shift report" : "Morning report"),
      run.hasReport && h("button", { class: "btn-outline", type: "button", onclick: () => toggleReport(id) }, state.reports[id] ? "Hide markdown" : "Markdown"),
      h("button", { class: "btn-outline", type: "button", onclick: () => toggleLog(id) }, state.logs[id] === undefined ? "Run log" : "Hide log")));
}

function progress(run) {
  if ((run.batchCount ?? 0) <= 0) return null;
  const done = Math.round((run.batchesDone / run.batchCount) * 100);
  return h("div", { class: "progress" },
    bar(`b:${run.runId}`, done, "Detection batches saved"),
    h("p", { class: "bar-note" }, `${run.batchesDone} of ${run.batchCount} batches saved · ${run.reruns} shuffled reruns`));
}

const fig = (value, label) => h("div", { class: "fig" }, h("div", { class: "stat-n" }, value), h("div", { class: "stat-l" }, label));

/** Cost of flakiness: red CI builds and CI time a month, saved by the fixes (or lost, before any fix). An estimate. */
function impactFigures(run) {
  const im = run.impact;
  if (!im || !run.flaky.length) return [];
  const anyFixed = im.saved.redBuildsPerMonth > 0;
  const builds = Math.round(anyFixed ? im.saved.redBuildsPerMonth : im.before.redBuildsPerMonth);
  const hours = anyFixed ? im.saved.ciHoursPerMonth : im.before.ciHoursPerMonth;
  return [
    fig(`≈ ${builds}`, anyFixed ? "fewer red CI builds a month" : "red CI builds a month from flakes"),
    fig(hours === null ? "Unknown" : ciTime(hours), anyFixed ? "CI time saved a month" : "CI time lost to re-runs a month"),
  ];
}

function impactNote(run) {
  const im = run.impact;
  if (!im || !run.flaky.length) return null;
  const red = im.saved.redBuildsPerMonth > 0
    ? `${Math.round(im.before.pRed * 100)}% of CI runs go red from flakes, ${Math.round(im.after.pRed * 100)}% after fixes`
    : `${Math.round(im.before.pRed * 100)}% of CI runs go red from flakes`;
  const parts = [`Estimate: ${red}`, `${im.ciRunsPerMonth} runs a month`];
  if (im.suiteMs) parts.push(`${(im.suiteMs / 1000).toFixed(1)} s suite`);
  return h("p", { class: "bar-note", title: im.assumptions }, parts.join(" · "));
}

function figures(run) {
  if (run.testsSeen <= 0) return null;
  const k = run.runId;
  const fixedN = run.outcomes.filter((o) => o.status === "fixed").length;
  const second = run.mode === "detect"
    ? fig(run.flaky.length ? pct(Math.max(...run.flaky.map((f) => f.failureRate))) : "0%", "worst failure rate")
    : fig([counter(fixedN, `x:${k}`), h("small", {}, " fixed")], "verified and gate-checked");
  return h("div", { class: "stats" },
    fig([counter(run.flaky.length, `f:${k}`), h("small", {}, ` of ${run.testsSeen}`)], "tests are flaky"),
    second,
    impactFigures(run));
}

function offenderRow(run, f, withOutcome, grow) {
  const o = run.outcomes.find((x) => x.testId === f.id);
  const fill = h("i");
  const w = Math.min(100, Math.round(f.failureRate * 100));
  growWidth(fill, grow ? 0 : w, w);
  return h("tr", {},
    h("td", { class: "num" }, pct(f.failureRate), h("span", { class: "rate", "aria-hidden": "true" }, fill)),
    h("td", { class: "num" }, f.shareOfRedBuilds === null ? "–" : pct(f.shareOfRedBuilds)),
    h("td", { class: "id" }, testCell(f.id)),
    withOutcome && h("td", {}, o ? h("span", { class: `tag ${o.status}`, title: o.reason }, OUTCOME_NAMES[o.status] ?? o.status) : ""));
}

function offenders(run) {
  if (!run.flaky.length) return null;
  const rows = run.impact?.offenders ?? run.flaky.map((f) => ({ ...f, shareOfRedBuilds: null }));
  const withOutcome = run.outcomes.length > 0;
  const grow = fresh(`o:${run.runId}`);
  return h("div", { class: "table-wrap" }, h("table", { class: "offenders" },
    h("thead", {}, h("tr", {},
      h("th", { scope: "col" }, "Fail rate"),
      h("th", { scope: "col", title: "Share of flaky-red CI builds this test takes part in (estimate)" }, "Red builds"),
      h("th", { scope: "col" }, "Test"),
      withOutcome && h("th", { scope: "col" }, "Outcome"))),
    h("tbody", {}, rows.map((f) => offenderRow(run, f, withOutcome, grow)))));
}

/** Tests that share a failure fingerprint: one diagnosis and one fix covers them all. */
function groupBlock(run) {
  if (!run.groups?.length) return null;
  return h("div", { class: "groups" },
    h("p", { class: "minor-h" }, "Shared causes"),
    run.groups.map((g) => {
      const o = run.outcomes.find((x) => x.testId === g.lead);
      const label = o?.status === "fixed" ? `One fix resolved ${g.members.length} tests` : `${g.members.length} tests share one root cause`;
      return h("div", { class: "group" },
        h("span", { class: `tag ${o ? o.status : ""}` }, label),
        h("ul", {}, g.members.map((m) => h("li", {}, testCell(m)))));
    }));
}

function stageTitle(st) {
  if (!st.artifact) return null;
  const parts = [st.attempt ? `Attempt ${st.attempt}: ${st.artifact}` : st.artifact];
  if (st.ts) parts.push(new Date(st.ts).toLocaleTimeString());
  return parts.join(" · ");
}

function stageChips(lane, endStatus) {
  const last = lane.stages.length - 1;
  return lane.stages.map((st, i) => {
    let tone = "";
    if (st.back) tone = "back";
    else if (i === last) tone = endStatus;
    return [
      i > 0 && h("i", { "aria-hidden": "true", style: `--n:${i * 2 - 1}` }, st.back ? "↩" : "→"),
      h("span", { class: `tag role ${tone}`, title: stageTitle(st), style: `--n:${i * 2}` }, st.back ? `back to ${roleName(st.role)}` : roleName(st.role)),
    ];
  });
}

/** Hand-off timeline: one lane per test, showing which agent passed work to which (hover for the artifact). */
function handoffBlock(run) {
  if (!run.handoffs?.length) return null;
  const back = run.handoffs.reduce((n, l) => n + l.stages.filter((s) => s.back).length, 0);
  const enter = fresh(`h:${run.runId}`);
  return h("div", { class: "handoffs" },
    h("p", { class: "minor-h" }, "Agent hand-offs", back ? h("span", {}, ` · ${back} sent back for another try`) : null),
    run.handoffs.map((lane) => {
      const outcome = run.outcomes.find((o) => o.testId === lane.testId);
      const group = lane.groupId && run.groups?.find((g) => g.groupId === lane.groupId);
      const more = group ? h("small", {}, ` + ${group.members.length - 1} more, same cause`) : null;
      return h("div", { class: enter ? "lane enter" : "lane" },
        h("div", { class: "id" }, testCell(lane.testId ?? lane.groupId ?? "run", more)),
        h("div", { class: "flow" }, stageChips(lane, outcome ? outcome.status : "")));
    }));
}

function cyclesTable(run, cycles) {
  return h("div", { class: "table-wrap" }, h("table", { class: "offenders" },
    h("thead", {}, h("tr", {}, ["Cycle", "Started", "Status", "Fixed", "Regressed", "Report"].map((t) => h("th", { scope: "col" }, t)))),
    h("tbody", {}, cycles.map((c) => h("tr", {},
      h("td", { class: "num" }, String(c.cycle)),
      h("td", {}, c.startedAt ? new Date(c.startedAt).toLocaleTimeString() : "–"),
      h("td", {}, h("span", { class: `tag ${CYCLE_TAGS[c.status] ?? ""}` }, c.status)),
      h("td", { class: "num" }, String(c.fixed)),
      h("td", { class: "num" }, String(c.regressions)),
      h("td", {}, c.hasReport ? h("a", { href: `/api/runs/${run.runId}/${c.runId}.html`, target: "_blank", rel: "noopener" }, "Open") : ""))))));
}

/** Overnight shift: cycles done, a per-test status strip from runs/history.json, and one row per cycle. */
function shiftBlock(run) {
  const s = run.shift;
  if (!s) return null;
  const done = s.cycles.length;
  const caught = s.cycles.reduce((n, c) => n + c.regressions, 0);
  const left = s.endsAt ? Math.max(0, new Date(s.endsAt).getTime() - Date.now()) : 0;
  const note = [`Cycle ${done} of ${s.cycleCount}`];
  if (s.intervalMs) note.push(`every ${Math.round(s.intervalMs / 60000)} min`);
  if (left && run.state === "running") note.push(`${Math.round(left / 60000)} min left`);
  if (caught) note.push(`${plural(caught, "regression")} caught`);
  if (s.resumes) note.push(`resumed ${s.resumes}×`);
  return h("div", { class: "shift" },
    bar(`s:${run.runId}`, s.cycleCount ? Math.round((done / s.cycleCount) * 100) : 0, "Shift cycles done"),
    h("p", { class: "bar-note" }, note.join(" · ")),
    s.history.length > 0 && h("div", { class: "flow", "aria-label": "Test status" },
      s.history.map((t) => h("span", { class: `tag ${t.state}`, title: `${t.testId} · ${t.state} since ${new Date(t.since).toLocaleString()}` }, `${t.state} · ${shortId(t.testId)}`))),
    s.cycles.length > 0 && cyclesTable(run, s.cycles));
}

function textPanel(key, text) {
  return h("pre", { class: fresh(key) ? "report enter" : "report" }, text);
}

function runBlock(run) {
  const id = run.runId;
  return h("div", { class: fresh(`r:${id}`) ? `run ${run.state} enter` : `run ${run.state}`, style: phase(1800) },
    runTop(run),
    shiftBlock(run),
    progress(run),
    figures(run),
    impactNote(run),
    offenders(run),
    groupBlock(run),
    handoffBlock(run),
    state.reports[id] && textPanel(`m:${id}`, state.reports[id]),
    state.logs[id] !== undefined && textPanel(`l:${id}`, state.logs[id] || "No log yet."));
}

// ---------- Repositories ----------

function optsFor(id) {
  return (state.opts[id] ??= { mode: "hunt", reruns: 50, verifyRuns: 200, fixer: state.defaultFixer, hours: 7, intervalMin: 45 });
}

function closeStart(id) {
  state.open.delete(id);
  seen.delete(`s:${id}`);
}

async function startRun(repo, o, button, err) {
  button.disabled = true;
  try {
    await api(`/api/repos/${repo.id}/runs`, "POST", { mode: o.mode, reruns: o.reruns, verifyRuns: o.verifyRuns, fixer: o.fixer, ...(o.mode === "shift" ? { hours: o.hours, intervalMin: o.intervalMin } : {}) });
    closeStart(repo.id);
    notify(`${o.mode === "shift" ? "Overnight shift" : "Night shift"} started on ${repo.name}.`);
    await refresh();
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
    button.disabled = false;
  }
}

function startPanel(repo) {
  const o = optsFor(repo.id);
  const seg = (key, label, items) => h("div", { class: "seg", role: "group", "aria-label": label },
    items.map(([v, text]) => h("button", { type: "button", "aria-pressed": String(o[key] === v), onclick: () => { o[key] = v; renderRepos(); } }, text)));
  const field = (key, label, min = 2, max = 1000, step = 1) => h("label", { class: "label" }, label,
    h("input", { class: "field", type: "number", min, max, step, value: o[key], oninput: (e) => { o[key] = Number(e.target.value); } }));
  const fixing = o.mode !== "detect";
  const err = h("p", { class: "error", hidden: true, role: "alert" });
  return h("div", { class: fresh(`s:${repo.id}`) ? "start enter" : "start" },
    h("div", { class: "row" },
      h("div", { class: "label" }, "What to run", seg("mode", "What to run", [["hunt", "Full hunt"], ["detect", "Find only"], ["shift", "Overnight shift"]])),
      field("reruns", "Detection reruns"),
      fixing && field("verifyRuns", "Verify reruns"),
      fixing && h("div", { class: "label" }, "Fixer", seg("fixer", "Fixer", [["omega", "Omega"], ["tirion", "Tirion"]]))),
    o.mode === "shift" && h("div", { class: "row" },
      field("hours", "Shift length (hours)", 0.01, 24, 0.25),
      field("intervalMin", "Minutes between cycles", 1, 240),
      h("p", { class: "bar-note" }, "Each cycle hunts new flaky tests and re-checks earlier fixes for regressions.")),
    h("div", { class: "row" },
      h("button", { class: "btn-3d", type: "button", onclick: (e) => startRun(repo, o, e.currentTarget, err) },
        o.mode === "shift" ? "Start overnight shift" : "Start the night shift", icon("arrow")),
      h("button", { class: "btn-outline", type: "button", onclick: () => { closeStart(repo.id); renderRepos(); } }, "Cancel")),
    err);
}

/** Remove asks twice: the first click arms the button for a few seconds. */
async function removeRepo(repo) {
  if (state.confirm !== repo.id) {
    state.confirm = repo.id;
    renderRepos();
    setTimeout(() => {
      if (state.confirm !== repo.id) return;
      state.confirm = null;
      renderRepos();
    }, 4000);
    return;
  }
  state.confirm = null;
  if (await act(`/api/repos/${repo.id}`, "DELETE")) notify(`Removed ${repo.name}. Its files were not touched.`);
}

function towerMood(runs) {
  if (runs.some((r) => r.state === "running")) return "live";
  if (!runs.length) return "idle";
  return runs[0].state === "finished" ? "lit" : "part";
}

function repoHead(repo, runs, active) {
  const arming = state.confirm === repo.id;
  return h("div", { class: "repo-head" },
    h("div", { class: "repo-id" },
      tower(towerMood(runs)),
      h("div", {},
        h("p", { class: "repo-name" }, repo.name),
        h("p", { class: "repo-meta" },
          h("span", {}, repo.kind === "git" ? "Cloned from" : "Local folder"),
          h("code", {}, repo.source),
          h("span", {}, plural(repo.testFiles, "test file")),
          repo.runner && h("span", { class: "rn" }, RUNNER_LABELS[repo.runner] ?? repo.runner)))),
    h("div", { class: "actions" },
      h("button", { class: arming ? "btn-outline danger armed" : "btn-outline danger", type: "button", onclick: () => removeRepo(repo) }, arming ? "Click again to remove" : "Remove"),
      !active && !state.open.has(repo.id) && h("button", { class: "btn-3d", type: "button", onclick: () => { state.open.add(repo.id); renderRepos(); } }, "Start", icon("arrow"))));
}

function repoCard(repo) {
  const runs = state.runs.filter((r) => r.repoId === repo.id);
  const active = runs.some((r) => r.state === "running");
  return h("div", { class: "glow-wrap", "data-reveal": fresh(`p:${repo.id}`) ? "" : null },
    h("div", { class: active ? "panel active" : "panel", style: phase(2600) },
      repoHead(repo, runs, active),
      repo.notes.length > 0 && h("ul", { class: "notes" }, repo.notes.map((n) => h("li", {}, icon("alert"), h("span", {}, n)))),
      state.open.has(repo.id) && startPanel(repo),
      runs.map(runBlock)));
}

/** Scrolls to an element, through the page's smooth scroller (site.js) when it is running. */
function scrollToEl(el, offset = -90) {
  if (globalThis.__lenis) globalThis.__lenis.scrollTo(el, { offset });
  else el.scrollIntoView({ behavior: motion ? "smooth" : "auto" });
}

function focusComposer() {
  scrollToEl($("#add-form"), -Math.round(innerHeight / 3));
  $("#source").focus({ preventScroll: true });
}

function emptyState() {
  return h("div", { class: "panel empty", "data-reveal": fresh("empty") ? "" : null },
    tower("idle"),
    h("h3", {}, "Nothing on tonight's list yet."),
    h("p", {}, "Paste a git URL or a local folder above. miro checks the project, finds its test framework and waits for you to start the night shift."),
    h("button", { class: "btn-outline", type: "button", onclick: focusComposer }, "Add a repository"));
}

function renderRepos() {
  const list = $("#repo-list");
  const n = state.repos.length;
  let count = "";
  if (n === 1) count = "1 repository";
  else if (n > 1) count = `${n} repositories`;
  $("[data-repo-count]").textContent = count;
  list.replaceChildren(...(n ? state.repos.map(repoCard) : [emptyState()]));
  reveal(list);
}

async function toggleReport(id) {
  if (state.reports[id]) {
    delete state.reports[id];
    seen.delete(`m:${id}`);
  } else {
    state.reports[id] = (await api(`/api/runs/${id}/report`)).markdown;
  }
  renderRepos();
}

async function toggleLog(id) {
  if (state.logs[id] === undefined) {
    const r = await api(`/api/runs/${id}`);
    state.logs[id] = [r.output, r.log].filter(Boolean).join("\n");
  } else {
    delete state.logs[id];
    seen.delete(`l:${id}`);
  }
  renderRepos();
}

/** Calls the API and refreshes. Returns false, after showing the error, when the call fails. */
async function act(path, method = "POST", message = "") {
  let ok = true;
  try {
    await api(path, method);
    if (message) notify(message);
  } catch (x) {
    ok = false;
    notify(x.message, "bad");
  }
  await refresh();
  return ok;
}

async function refresh() {
  try {
    const data = await api("/api/overview");
    Object.assign(state, { repos: data.repos, runs: data.runs, services: data.services, defaultFixer: data.defaultFixer ?? "omega" });
    renderServices();
    // Don't rebuild the list while someone is typing in a start panel.
    if (!document.activeElement?.closest?.(".start")) renderRepos();
  } catch (x) {
    console.error(x);
  }
}

async function addRepo(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const btn = $("#add-btn"), err = $("#add-error"), input = $("#source");
  btn.disabled = true;
  err.hidden = true;
  form.classList.add("busy");
  btn.firstElementChild.textContent = "Adding…";
  try {
    const repo = await api("/api/repos", "POST", { source: input.value });
    input.value = "";
    state.open.add(repo.id);
    await refresh();
    notify(`Added ${repo.name}. Choose how to run it tonight.`);
    scrollToEl($("#repos"));
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  }
  form.classList.remove("busy");
  btn.disabled = false;
  btn.firstElementChild.textContent = "Add repository";
}

// ---------- The hero: the night drawn as the moon crossing six steps ----------

/** Splits the headline into words so they can rise in one after another. */
function splitWords(el) {
  if (!el || !motion) return;
  let n = 0;
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType !== Node.TEXT_NODE) {
        walk(child);
        continue;
      }
      const words = child.textContent.split(/(\s+)/).filter(Boolean).map((part) => {
        if (!part.trim()) return part;
        n += 1;
        return h("span", { class: "wd", style: `--w:${n}` }, part);
      });
      child.replaceWith(...words);
    }
  };
  walk(el);
}

function addStars() {
  const sky = $(".sky");
  for (let i = 1; i <= 30; i++) {
    // A low-discrepancy sequence spreads the stars evenly without random numbers.
    const x = ((i * 0.618034) % 1) * 100;
    const y = ((i * 0.754878) % 1) * 64;
    sky.append(h("i", { class: "star", style: `--x:${x.toFixed(2)}%;--y:${y.toFixed(2)}%;--d:${(-(i % 9) * 0.6).toFixed(1)}s;--s:${i % 5 === 0 ? 3 : 2}px` }));
  }
}

const NIGHT_MS = 7200;
/** The arc in the hero drawing (index.html): centre and radius in its viewBox. */
const ARC = { x: 320, y: 330, r: 236 };
let nightFrame = 0;

/** Places the moon at a point of the night: 0 is 23:00 on the left horizon, 1 is 07:00 on the right. */
function drawNight(p, at) {
  const a = Math.PI * (1 - at);
  p.moon.setAttribute("transform", `translate(${(ARC.x + ARC.r * Math.cos(a)).toFixed(1)} ${(ARC.y - ARC.r * Math.sin(a)).toFixed(1)})`);
  const q = Math.min(1, Math.max(0, at));
  p.trail.style.strokeDashoffset = String(1 - q);
  const mins = 23 * 60 + Math.round(q * 96) * 5;
  p.hh.textContent = String(Math.floor(mins / 60) % 24).padStart(2, "0");
  p.mm.textContent = String(mins % 60).padStart(2, "0");
  for (const [i, g] of p.steps.entries()) g.classList.toggle("on", q >= (i + 1) / 7);
}

function morning(p) {
  p.fig.classList.add("done");
  p.hero.classList.add("day");
}

function playNight(p) {
  cancelAnimationFrame(nightFrame);
  p.fig.classList.remove("done");
  p.hero.classList.remove("day");
  if (!motion) {
    drawNight(p, 1.08);
    morning(p);
    return;
  }
  const t0 = performance.now();
  const tick = (now) => {
    const k = Math.min(1, (now - t0) / NIGHT_MS);
    const eased = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    drawNight(p, -0.08 + eased * 1.16);
    if (k < 1) nightFrame = requestAnimationFrame(tick);
    else morning(p);
  };
  nightFrame = requestAnimationFrame(tick);
}

function setupNight() {
  const fig = $("[data-tonight]");
  if (!fig) return;
  const p = {
    fig,
    hero: fig.closest("section") ?? fig,
    moon: fig.querySelector("[data-moon]"),
    trail: fig.querySelector("[data-trail]"),
    hh: fig.querySelector("[data-hh]"),
    mm: fig.querySelector("[data-mm]"),
    steps: [...fig.querySelectorAll("[data-step]")],
  };
  fig.querySelector("[data-replay]").addEventListener("click", () => playNight(p));
  if (!motion || !("IntersectionObserver" in globalThis)) {
    playNight(p);
    return;
  }
  drawNight(p, -0.08);
  new IntersectionObserver((entries, obs) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    obs.disconnect();
    setTimeout(() => playNight(p), 900);
  }, { threshold: 0.35 }).observe(fig);
}

/** The header sits on the page at the top and lifts onto a white card as soon as the page scrolls. */
function watchHeader() {
  const top = $("[data-top]");
  const update = () => top.classList.toggle("solid", globalThis.scrollY > 30);
  update();
  globalThis.addEventListener("scroll", update, { passive: true });
}

splitWords($("[data-split]"));
addStars();
watchHeader();
setupNight();
reveal(document);
$("#add-form").addEventListener("submit", addRepo);

void refresh();
setInterval(() => {
  if (state.runs.some((r) => r.state === "running")) void refresh();
}, 3000);
