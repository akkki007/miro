// The night as it happened: one row per agent, bars where it held the work, drawn from run
// a1-check's log on the Morning Report's own time axis. Scrolling moves a playhead through it.
import { gsap } from "gsap";

const NAMES = {
  runner: "Runner",
  triage: "Triage",
  detective: "Detective",
  fixer: "Fixer",
  gatekeeper: "Gatekeeper",
  verifier: "Verifier",
  reporter: "Reporter",
};

// What was going on at each point of the axis (in %), checked against the run's log.
const STORY = [
  [0, "The Runner reruns all 30 tests 20 times, each run in a new shuffled order."],
  [4.5, "Stopped. The process was killed here and came back 1 h 11 min later, from its last checkpoint."],
  [12.6, "Triage sorts the 7 flaky tests into 6 causes. The Detective reads each failing order and the code behind it."],
  [17.1, "Stopped again, for 8 minutes. It resumed from the last checkpoint, so finished work was never redone."],
  [25.1, "Killed twice more in the next three minutes. Each time it carried on from where it was saved."],
  [32.4, "The first fix: the Fixer edits a copy of the repo, the Gatekeeper checks the change, the Verifier reruns the test 20 times."],
  [90, "The other fixes go through the same three checks and 20 reruns each. One test runs out of tries and is left for a person."],
  [99.4, "The Reporter writes the morning report and waits for you. Nothing is merged."],
];

const two = (n) => String(n).padStart(2, "0");
// The board's clock, with narrow colons: tabular figures keep it from jittering while it runs.
const clock = (ms) => {
  const s = Math.round(ms / 1000);
  const c = '<span class="colon">:</span>';
  return `${Math.floor(s / 3600)}${c}${two(Math.floor((s % 3600) / 60))}${c}${two(s % 60)}`;
};
const hm = (ms) => {
  const m = Math.round(ms / 60000);
  return `${Math.floor(m / 60)}:${two(m % 60)}`;
};
const length = (ms) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

/** Elapsed time at a position on the squeezed axis. */
function timeAt(p, pieces) {
  for (const [x, w, from, to] of pieces) if (p <= x + w) return from + (Math.max(0, p - x) / w) * (to - from);
  return pieces.at(-1)[3];
}

export function buildBoard(board, data, { still }) {
  const lanes = board.querySelector("[data-lanes]");
  const rows = data.agents
    .map(
      (a) =>
        `<div class="lane"><span class="who">${NAMES[a.role]}</span><div class="track"><div class="bars">${a.spans
          .map(([x, w]) => `<i class="bar" style="left:${x}%;width:${w}%"></i>`)
          .join("")}</div></div></div>`,
    )
    .join("");
  const stops = data.gaps
    .map((g) => `<div class="stop" style="left:${g.at}%;width:${g.w}%"><span>Stopped<br>${length(g.ms)}</span></div>`)
    .join("");
  const resumes = data.resumes.map((r) => `<div class="resume" style="left:${r}%"></div>`).join("");
  lanes.innerHTML = `${rows}<div class="over">${stops}${resumes}<div class="head-line"></div></div>`;

  // A tick where each stretch of work starts, and one at the end, in hours and minutes.
  const ticks = data.pieces.filter((p) => !p[4]).map((p) => [p[0], p[2]]);
  ticks.push([100, data.run.durationMs]);
  board.querySelector("[data-axis]").innerHTML = ticks
    .map(([x, t]) => `<span style="left:${x}%">${hm(t)}</span>`)
    .join("");
  board.insertAdjacentHTML(
    "beforeend",
    `<p class="legend"><span><i class="lb"></i>An agent holding the work</span><span><i class="ls"></i>Stopped, nothing running</span><span><i class="lr"></i>Killed and resumed here</span></p>`,
  );

  const elapsed = board.querySelector("[data-elapsed]");
  const now = board.querySelector("[data-now]");
  const who = [...board.querySelectorAll(".who")];
  let said = "";
  const set = (p) => {
    board.style.setProperty("--p", p.toFixed(2));
    elapsed.innerHTML = clock(timeAt(p, data.pieces));
    const line = [...STORY].reverse().find(([at]) => p >= at)[1];
    if (line !== said) now.textContent = said = line;
    data.agents.forEach((a, i) => who[i].classList.toggle("on", a.spans.some(([x, w]) => p >= x - 0.4 && p <= x + w + 0.4)));
  };

  if (still) return set(100);
  set(0);
  const state = { p: 0 };
  const pinned = matchMedia("(min-width: 761px)").matches;
  gsap.to(state, {
    p: 100,
    ease: "none",
    duration: pinned ? 1 : 7,
    onUpdate: () => set(state.p),
    scrollTrigger: pinned
      ? { trigger: board.closest("[data-pin]"), start: "top top", end: "+=1700", pin: true, scrub: 0.7 }
      : { trigger: board, start: "top 70%" },
  });
}
