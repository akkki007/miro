/* Miro app: vanilla JS, no build step. All text goes through textContent, never innerHTML. */
const $ = (sel) => document.querySelector(sel);
const state = { repos: [], runs: [], services: [], defaultFixer: "omega", open: new Set(), opts: {}, reports: {}, logs: {} };

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, method = "GET", body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : method === "GET" ? undefined : "{}",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const pct = (r) => `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`;
const ciTime = (hours) => (Math.round(hours * 60) < 1 ? "< 1 min" : hours < 1 ? `≈ ${Math.round(hours * 60)} min` : `≈ ${hours.toFixed(1)} h`);

/** Cost of flakiness: red CI builds and CI time a month, saved by the fixes (or lost, before any fix). An estimate. */
function impactBlock(run) {
  const im = run.impact;
  if (!im || !run.flaky.length) return null;
  const anyFixed = im.saved.redBuildsPerMonth > 0;
  const builds = Math.round(anyFixed ? im.saved.redBuildsPerMonth : im.before.redBuildsPerMonth);
  const hours = anyFixed ? im.saved.ciHoursPerMonth : im.before.ciHoursPerMonth;
  return h("div", {},
    h("div", { class: "stats" },
      h("div", {}, h("div", { class: "stat-n" }, `≈ ${builds}`),
        h("div", { class: "stat-l" }, anyFixed ? "fewer red CI builds a month" : "red CI builds a month from flakes")),
      h("hr"),
      h("div", {}, h("div", { class: "stat-n" }, hours === null ? "Unknown" : ciTime(hours)),
        h("div", { class: "stat-l" }, anyFixed ? "CI time saved a month" : "CI time lost to re-runs a month"))),
    h("p", { class: "bar-note", title: im.assumptions },
      `Estimate · ${Math.round(im.before.pRed * 100)}% of CI runs go red from flakes${anyFixed ? `, ${Math.round(im.after.pRed * 100)}% after fixes` : ""} · ${im.ciRunsPerMonth} runs a month${im.suiteMs ? ` · ${(im.suiteMs / 1000).toFixed(1)} s suite` : ""}`));
}
const arrow = () => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  for (const [k, v] of Object.entries({ d: "M2.5 8h11M9 3.5 13.5 8 9 12.5", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" })) p.setAttribute(k, v);
  s.append(p);
  return s;
};

function renderServices() {
  const list = $("#service-list");
  list.replaceChildren(
    ...state.services.map((s, i) =>
      h("div", { class: "panel svc" },
        h("span", { class: "svc-n" }, String(i + 1).padStart(2, "0")),
        h("h3", {}, s.name),
        h("p", { class: "tg" }, s.tagline),
        h("p", { class: "d" }, s.description),
        h("div", { class: "svc-foot" },
          h("span", { class: "chip" }, h("i", { class: `dot ${s.ready ? "ok" : "warn"}` }), s.readiness),
          h("b", {}, s.powered)),
      )),
  );
}

function optsFor(id) {
  return (state.opts[id] ??= { mode: "hunt", reruns: 50, verifyRuns: 200, fixer: state.defaultFixer });
}

const roleName = (r) => r.charAt(0).toUpperCase() + r.slice(1);

function laneLabel(run, lane) {
  const group = lane.groupId && run.groups?.find((g) => g.groupId === lane.groupId);
  const name = lane.testId ?? lane.groupId ?? "run";
  return group ? `${name} + ${group.members.length - 1} more (same root cause)` : name;
}

/** Tests that share a failure fingerprint: one diagnosis and one fix covers them all. */
function groupBlock(run) {
  if (!run.groups?.length) return null;
  return h("div", { class: "groups" },
    run.groups.map((g) => {
      const o = run.outcomes.find((x) => x.testId === g.lead);
      const label = o?.status === "fixed" ? `1 fix resolved ${g.members.length} tests` : `${g.members.length} tests share one root cause`;
      return h("div", { class: "group" },
        h("span", { class: `tag ${o ? o.status : ""}` }, label),
        h("ul", {}, g.members.map((m) => h("li", { class: "id" }, m))));
    }));
}

/** Hand-off timeline: one lane per test, showing which agent passed work to which (hover for the artifact). */
function handoffBlock(run) {
  if (!run.handoffs?.length) return null;
  const back = run.handoffs.reduce((n, l) => n + l.stages.filter((s) => s.back).length, 0);
  return h("div", { class: "handoffs" },
    h("p", { class: "bar-note" }, `Agent hand-offs${back ? ` · ${back} sent back for another try` : ""}`),
    run.handoffs.map((lane) => {
      const outcome = run.outcomes.find((o) => o.testId === lane.testId);
      const last = lane.stages.length - 1;
      return h("div", { class: "lane" },
        h("div", { class: "id" }, laneLabel(run, lane)),
        h("div", { class: "flow" }, lane.stages.map((st, i) => [
          i > 0 && h("i", { "aria-hidden": "true" }, st.back ? "↩" : "→"),
          h("span", {
            class: `tag ${st.back ? "back" : i === last && outcome ? outcome.status : ""}`,
            title: st.artifact ? `${st.attempt ? `Attempt ${st.attempt}: ` : ""}${st.artifact}${st.ts ? ` · ${new Date(st.ts).toLocaleTimeString()}` : ""}` : null,
          }, `${st.back ? "back to " : ""}${roleName(st.role)}`),
        ])));
    }));
}

function runBlock(run) {
  const live = run.state === "running";
  const pctDone = run.batchCount ? Math.round((run.batchesDone / run.batchCount) * 100) : 0;
  const dotClass = live ? "live" : run.state === "finished" ? "ok" : "warn";
  const label = live ? "Running" : run.state === "finished" ? "Finished" : "Stopped, can resume";
  const fixedN = run.outcomes.filter((o) => o.status === "fixed").length;
  return h("div", { class: "run" },
    h("div", { class: "run-top" },
      h("span", { class: "chip" }, h("i", { class: `dot ${dotClass}` }), `${label} · ${run.mode === "hunt" ? "Full hunt" : "Find flaky tests"} · ${run.runId}`),
      h("div", { class: "actions" },
        live && h("button", { class: "btn-outline danger", onclick: () => act(`/api/runs/${run.runId}/stop`) }, "Stop"),
        run.state === "stopped" && h("button", { class: "btn-outline", onclick: () => act(`/api/runs/${run.runId}/resume`) }, "Resume"),
        run.hasReport && h("a", { class: "btn-outline", href: `/api/runs/${run.runId}/report.html`, target: "_blank", rel: "noopener" }, "Morning report"),
        run.hasReport && h("button", { class: "btn-outline", onclick: () => toggleReport(run.runId) }, state.reports[run.runId] ? "Hide markdown" : "Markdown"),
        h("button", { class: "btn-outline", onclick: () => toggleLog(run.runId) }, state.logs[run.runId] !== undefined ? "Hide log" : "Run log"))),
    run.batchCount > 0 && h("div", {},
      h("div", { class: "bar", role: "progressbar", "aria-valuenow": pctDone, "aria-valuemin": 0, "aria-valuemax": 100 }, h("i", { style: `width:${pctDone}%` })),
      h("p", { class: "bar-note" }, `${run.batchesDone} of ${run.batchCount} batches saved · ${run.reruns} shuffled reruns`)),
    run.testsSeen > 0 && h("div", { class: "stats" },
      h("div", {}, h("div", { class: "stat-n" }, `${run.flaky.length} of ${run.testsSeen}`), h("div", { class: "stat-l" }, "tests are flaky")),
      h("hr"),
      h("div", {}, h("div", { class: "stat-n" }, run.mode === "hunt" ? `${fixedN} fixed` : run.flaky.length ? pct(Math.max(...run.flaky.map((f) => f.failureRate))) : "0%"),
        h("div", { class: "stat-l" }, run.mode === "hunt" ? "verified and gate-checked" : "worst failure rate"))),
    impactBlock(run),
    run.flaky.length > 0 && h("table", { class: "offenders" },
      h("thead", {}, h("tr", {}, h("th", {}, "Rate"), h("th", { title: "Share of flaky-red CI builds this test takes part in (estimate)" }, "Red builds"), h("th", {}, "Test"), run.outcomes.length ? h("th", {}, "Outcome") : null)),
      h("tbody", {}, (run.impact?.offenders ?? run.flaky.map((f) => ({ ...f, shareOfRedBuilds: null }))).map((f) => {
        const o = run.outcomes.find((x) => x.testId === f.id);
        return h("tr", {},
          h("td", { class: "num" }, pct(f.failureRate),
            h("div", { class: "rate", role: "presentation" }, h("i", { style: `width:${Math.min(100, Math.round(f.failureRate * 100))}%` }))),
          h("td", { class: "num" }, f.shareOfRedBuilds === null ? "–" : pct(f.shareOfRedBuilds)),
          h("td", { class: "id" }, f.id),
          run.outcomes.length ? h("td", {}, o ? h("span", { class: `tag ${o.status}`, title: o.reason }, o.status) : "") : null);
      }))),
    groupBlock(run),
    handoffBlock(run),
    state.reports[run.runId] && h("pre", { class: "report" }, state.reports[run.runId]),
    state.logs[run.runId] !== undefined && h("pre", { class: "report" }, state.logs[run.runId] || "No log yet."),
  );
}

function startPanel(repo) {
  const o = optsFor(repo.id);
  const rerender = () => renderRepos();
  const seg = (key, items) => h("div", { class: "seg", role: "group" },
    items.map(([v, text]) => h("button", { type: "button", "aria-pressed": String(o[key] === v), onclick: () => { o[key] = v; rerender(); } }, text)));
  const num = (key, label) => h("label", { class: "label" }, label,
    h("input", { class: "field", type: "number", min: 2, max: 1000, value: o[key], oninput: (e) => { o[key] = Number(e.target.value); } }));
  const err = h("p", { class: "error", hidden: true, role: "alert" });
  return h("div", { class: "start" },
    h("div", { class: "row" },
      h("div", { class: "label" }, "What to run", seg("mode", [["hunt", "Full hunt"], ["detect", "Find only"]])),
      num("reruns", "Detection reruns"),
      o.mode === "hunt" && num("verifyRuns", "Verify reruns"),
      o.mode === "hunt" && h("div", { class: "label" }, "Fixer", seg("fixer", [["omega", "Omega"], ["tirion", "Tirion"]]))),
    h("div", { class: "row" },
      h("button", { class: "btn-3d", type: "button", onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { await api(`/api/repos/${repo.id}/runs`, "POST", { mode: o.mode, reruns: o.reruns, verifyRuns: o.verifyRuns, fixer: o.fixer }); state.open.delete(repo.id); await refresh(); }
        catch (x) { err.textContent = x.message; err.hidden = false; e.currentTarget.disabled = false; }
      } }, "Start the night shift", arrow()),
      h("button", { class: "btn-outline", type: "button", onclick: () => { state.open.delete(repo.id); rerender(); } }, "Cancel")),
    err);
}

function renderRepos() {
  const list = $("#repo-list");
  if (!state.repos.length) {
    list.replaceChildren(h("div", { class: "panel empty" }, "No repositories yet. Add one above to get started."));
    return;
  }
  list.replaceChildren(...state.repos.map((repo) => {
    const runs = state.runs.filter((r) => r.repoId === repo.id);
    const active = runs.some((r) => r.state === "running");
    return h("div", { class: "glow-wrap" }, h("div", { class: "panel" },
      h("div", { class: "repo-head" },
        h("div", {}, h("p", { class: "repo-name" }, repo.name),
          h("p", { class: "repo-meta" }, `${repo.kind === "git" ? "Cloned from" : "Local"} · ${repo.source} · ${repo.testFiles} test file${repo.testFiles === 1 ? "" : "s"}`)),
        h("div", { class: "actions" },
          h("button", { class: "btn-outline danger", onclick: async () => { if (confirm(`Remove "${repo.name}" from Miro? Your files are not deleted.`)) { await act(`/api/repos/${repo.id}`, "DELETE"); } } }, "Remove"),
          !active && h("button", { class: "btn-3d", onclick: () => { state.open.add(repo.id); renderRepos(); } }, "Start", arrow()))),
      repo.notes.length > 0 && h("ul", { class: "notes" }, repo.notes.map((n) => h("li", {}, n))),
      state.open.has(repo.id) && startPanel(repo),
      runs.map(runBlock)));
  }));
}

async function toggleReport(id) {
  if (state.reports[id]) delete state.reports[id];
  else state.reports[id] = (await api(`/api/runs/${id}/report`)).markdown;
  renderRepos();
}
async function toggleLog(id) {
  if (state.logs[id] !== undefined) delete state.logs[id];
  else { const r = await api(`/api/runs/${id}`); state.logs[id] = [r.output, r.log].filter(Boolean).join("\n"); }
  renderRepos();
}
async function act(path, method = "POST") {
  try { await api(path, method); } catch (x) { alert(x.message); }
  await refresh();
}

async function refresh() {
  try {
    const data = await api("/api/overview");
    Object.assign(state, { repos: data.repos, runs: data.runs, services: data.services, defaultFixer: data.defaultFixer ?? "omega" });
    renderServices();
    // Don't rebuild the list while someone is typing in a start panel.
    if (!document.activeElement?.closest?.(".start")) renderRepos();
  } catch (x) { console.error(x); }
}

$("#add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#add-btn"), err = $("#add-error"), input = $("#source");
  btn.disabled = true; err.hidden = true;
  btn.firstElementChild.textContent = "Adding…";
  try {
    const repo = await api("/api/repos", "POST", { source: input.value });
    input.value = ""; state.open.add(repo.id);
    await refresh();
    document.getElementById("repos").scrollIntoView({ behavior: "smooth" });
  } catch (x) { err.textContent = x.message; err.hidden = false; }
  btn.disabled = false; btn.firstElementChild.textContent = "Add repository";
});

void refresh();
setInterval(() => { if (state.runs.some((r) => r.state === "running")) void refresh(); }, 3000);
