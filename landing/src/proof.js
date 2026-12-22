// Before and after, one row per flaky test: each dot is one full run of the suite in a new
// shuffled order. Counts from run a1-check; failed runs come first in each row.
import { gsap } from "gsap";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const base = (file) => file.split("/").at(-1);

function dots(runs, fails, cls) {
  return `<div class="dots" aria-hidden="true">${Array.from({ length: runs }, (_, i) => `<i class="d ${i < fails ? "f" : cls}"></i>`).join("")}</div>`;
}

export function buildProof(root, tests, { still }) {
  const flaky = tests.filter((t) => t.state !== "healthy").sort((a, b) => b.failures - a.failures);
  const head = `<div class="prow th" aria-hidden="true"><span>Test, and what caused it</span><span>Before the fix</span><span></span><span>After the fix</span></div>`;
  const rows = flaky.map((t) => {
    const after =
      t.state === "fixed"
        ? `${dots(t.runs, 0, "g")}<p class="cnt">${t.after} of ${t.runs} passed</p>`
        : `<p class="need"><i></i>Needs you. Three fixes were tried and none held.</p>`;
    return `<div class="prow"><div class="pname"><b>${esc(t.name)}</b><span>${esc(t.cause)} · ${esc(base(t.file))}</span></div><div>${dots(
      t.runs,
      t.failures,
      "p",
    )}<p class="cnt">${t.failures} of ${t.runs} failed</p></div><span class="arrow" aria-hidden="true">→</span><div>${after}</div></div>`;
  });
  root.innerHTML = head + rows.join("");
  root.setAttribute("role", "list");
  if (still) return;

  const tl = gsap.timeline({ scrollTrigger: { trigger: root, start: "top 72%" } });
  root.querySelectorAll(".prow:not(.th)").forEach((row, i) => {
    const [before, after] = row.querySelectorAll(".dots");
    tl.from(before.children, { scale: 0, duration: 0.22, stagger: 0.018, ease: "back.out(3)" }, i * 0.16);
    if (after) tl.from(after.children, { scale: 0, duration: 0.2, stagger: 0.012, ease: "back.out(3)" }, i * 0.16 + 0.45);
  });
}
