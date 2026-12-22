/* The story sections of the page, drawn from the demo repo's real run a1-check (data/run.json).
   app.js owns the live parts (repositories, runs, tonight's steps); this file never touches them. */
import { buildGate } from "./site/gate.js";
import { buildBoard } from "./site/night.js";
import { buildProof } from "./site/proof.js";
import { drawTower, playNight, windowTips } from "./site/tower.js";

const { gsap, ScrollTrigger } = window;
gsap.registerPlugin(ScrollTrigger);
const still = !document.documentElement.classList.contains("js");
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Smooth scrolling for the whole page. Only the scroll is smoothed: the mouse pointer is the system one, with no lag.
// It runs on GSAP's ticker so the scroll scenes stay in step. app.js uses window.__lenis for its own scrolling.
if (!still && window.Lenis) {
  const lenis = new window.Lenis({ lerp: 0.16, smoothWheel: true, syncTouch: false });
  window.__lenis = lenis;
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((t) => lenis.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
  // In-page links glide to their section, below the fixed header.
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[href^="#"]');
    if (!a) return;
    const id = a.getAttribute("href");
    const target = id === "#top" ? 0 : document.querySelector(id);
    if (target === null) return;
    e.preventDefault();
    lenis.scrollTo(target, { offset: id === "#top" ? 0 : -90 });
  });
}

const data = await fetch("/data/run.json").then((r) => r.json());

// ---------- Real numbers from run a1-check ----------

const flaky = data.tests.filter((t) => t.state !== "healthy").sort((a, b) => b.failures - a.failures);
const fixed = flaky.filter((t) => t.state === "fixed").length;
const needs = flaky.filter((t) => t.state === "needs").length;
const spend = `$${data.run.spendUsd.toFixed(4)}`;
for (const el of $$("[data-spend]")) el.textContent = spend;
for (const el of $$("[data-calls]")) el.textContent = String(data.run.calls);

const stat = { tests: data.tests.length, flaky: flaky.length, fixed, spend };
for (const el of $$("[data-stat]")) el.textContent = String(stat[el.dataset.stat]);

$("[data-flaky-sum]").textContent = `${flaky.length} of ${data.tests.length}`;
$("[data-flaky-list]").innerHTML = flaky
  .map((t) => {
    const rate = Math.round((t.failures / t.runs) * 100);
    const ok = t.state === "fixed";
    return `<li class="${ok ? "ok" : "need"}"><span class="nm" title="${esc(t.name)}">${esc(t.name)}</span><span class="rt"><i style="width:${rate}%"></i></span><span class="pc">${rate}%</span></li>`;
  })
  .join("");

$("[data-donut]").style.setProperty("--k", (fixed / flaky.length).toFixed(3));
$("[data-fixed-n]").textContent = String(fixed);
$("[data-fixed-n2]").textContent = String(fixed);
$("[data-flaky-n]").textContent = String(flaky.length);
$("[data-needs-n]").textContent = String(needs);

// The hand-off feed: one real fix from the run, passed from agent to agent.
const good = data.tests.find((t) => t.name === "saved user can be read back");
const causes = new Set(flaky.map((t) => t.cause)).size;
const feed = [
  ["R", "Runner", `Ran all ${data.tests.length} tests ${data.run.reruns} times in random order. ${flaky.length} failed now and then.`],
  ["T", "Triage", `${flaky.length} flaky tests, ${causes} different causes. Two cart tests share a cause, so one fix covers both.`],
  ["D", "Detective", `“${good.name}”: the test reads the user before saving has finished (a missing await).`],
  ["F", "Fixer", `Added the missing await in ${good.change.files.map((f) => f.split("/").at(-1)).join(", ")}. ${good.change.lines} lines changed.`],
  ["G", "Gatekeeper", `No shortcuts. A second AI is ${good.reviewer}% sure it is right. Code quality OK.`],
  ["V", "Verifier", `Passed ${good.after} of ${good.runs} runs. Nothing else broke.`],
];
$("[data-feed]").innerHTML = feed
  .map(([a, who, text], i) => `<li style="--i:${i}"><span class="av">${a}</span><div><b>${who}</b><p>${esc(text)}</p></div></li>`)
  .join("");

// ---------- Hero (app.js has already split the headline into words) ----------

if (!still) {
  gsap
    .timeline({ defaults: { ease: "power4.out" } })
    .from(".nav-in", { y: -14, opacity: 0, duration: 0.8 }, 0)
    .from(".hero h1 .wd", { yPercent: 60, opacity: 0, duration: 1.1, stagger: 0.07 }, 0.12)
    .from([".hero .lede", ".hero .add", ".hero .hint", ".hero .fw"], { y: 18, opacity: 0, duration: 0.9, stagger: 0.08 }, 0.45)
    .from(".scene", { y: 60, opacity: 0, duration: 1.2 }, 0.6)
    .from(".float", { y: 36, opacity: 0, duration: 1, stagger: 0.12 }, 0.9);
  gsap.fromTo(".donut .val", { "--k": 0 }, { "--k": fixed / flaky.length, duration: 1.6, ease: "power2.out", delay: 1.4 });
}

const scene = drawTower($("[data-tower]"), data.tests);
windowTips(scene, $("[data-tip]"));
const tally = $("[data-tally]");
let night;
const playHero = () => {
  night?.kill();
  tally.textContent = "Each window is one test in our demo project. Hover to see it.";
  night = playNight(scene, {
    still,
    onDone: () => {
      tally.textContent = `${fixed} fixed. ${needs} still needs a person. Hover a window.`;
      night?.keepFlickering?.();
    },
  });
};
playHero();
$("[data-tower-replay]").addEventListener("click", playHero);

// ---------- Story sections ----------

buildBoard($("[data-board]"), data, { still });
buildProof($("[data-proof]"), data.tests, { still });
buildGate($("[data-pipe]"), data, { still });

if (!still) {
  // Headings and cards of the story sections rise in as they come into view.
  // The live sections (#repos, #services) are left alone: app.js rebuilds them.
  const story = ".stackband, .why, .night, .agents, .proof, .gate, .report, .fwk, .cli, .faq, .close";
  for (const el of $$(".head, .why-copy, .report-copy, .card:not(.float), .feed .msgs li, .chips li, .close-in")) {
    if (!el.closest(story)) continue;
    gsap.from(el, { y: 26, opacity: 0, duration: 0.9, ease: "power3.out", scrollTrigger: { trigger: el, start: "top 88%", once: true } });
  }
  gsap.fromTo(
    "[data-paper]",
    { rotateX: 22, y: 70, scale: 0.94 },
    { rotateX: 0, y: 0, scale: 1, ease: "none", scrollTrigger: { trigger: "[data-stage]", start: "top 95%", end: "top 35%", scrub: true } },
  );
}

// If the report picture fails (say the server was restarting), try once more a moment later.
const paperImg = $("[data-paper] img");
paperImg?.addEventListener(
  "error",
  () => setTimeout(() => { paperImg.src = `/img/report.webp?retry=${Date.now()}`; }, 1500),
  { once: true },
);

// Copy the commands, without the comment lines.
for (const button of $$("[data-copy]")) {
  button.addEventListener("click", async () => {
    const block = document.getElementById(button.dataset.copy);
    if (!block || !navigator.clipboard) return;
    const commands = block.textContent
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .join("\n");
    try {
      await navigator.clipboard.writeText(commands);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Press Ctrl+C";
    }
    setTimeout(() => (button.textContent = "Copy"), 1800);
  });
}

// Only one answer open at a time.
for (const d of $$(".qa details")) {
  d.addEventListener("toggle", () => {
    if (d.open) for (const other of $$(".qa details")) if (other !== d) other.open = false;
  });
}

// The live list above changes height as runs load, so measure the scroll scenes again when it does.
new ResizeObserver(() => ScrollTrigger.refresh()).observe($("#repos"));
document.fonts?.ready.then(() => ScrollTrigger.refresh()).catch(() => {});
