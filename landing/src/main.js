import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import data from "./data/run.json";
import { buildGate } from "./gate.js";
import { buildBoard } from "./night.js";
import { buildProof } from "./proof.js";
import { drawTower, playNight, windowTips } from "./tower.js";

gsap.registerPlugin(ScrollTrigger);
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

// Smooth scrolling, stepped by GSAP's ticker so the scroll scenes stay in time with it.
if (!still) {
  const lenis = new Lenis({ lerp: 0.12 });
  window.__lenis = lenis;
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((t) => lenis.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    a.addEventListener("click", (e) => {
      const id = a.getAttribute("href");
      const target = id === "#top" ? 0 : document.querySelector(id);
      if (target === null) return;
      e.preventDefault();
      lenis.scrollTo(target, { offset: id === "#top" ? 0 : -84 });
    });
  }
}

// The bar is clear over the evening sky and turns white once the page moves.
const nav = document.querySelector("[data-nav]");
ScrollTrigger.create({ start: 30, end: "max", onToggle: (s) => nav.classList.toggle("solid", s.isActive) });

// Real numbers from run a1-check.
const fixed = data.tests.filter((t) => t.state === "fixed").length;
const needs = data.tests.filter((t) => t.state === "needs").length;
document.querySelector("[data-spend]").textContent = `$${data.run.spendUsd.toFixed(4)}`;
document.querySelector("[data-calls]").textContent = String(data.run.calls);

// Hero: the headline settles in word by word, then the night plays out on the tower.
const h1 = document.querySelector("[data-split]");
h1.innerHTML = h1.textContent
  .trim()
  .split(/\s+/)
  .map((w) => `<span class="wd">${w}</span>`)
  .join(" ");
if (!still) {
  const intro = gsap.timeline({ defaults: { ease: "power4.out" } });
  intro
    .from(".hero .wd", { yPercent: 70, opacity: 0, duration: 1.1, stagger: 0.07 }, 0.1)
    .from([".lede", ".hero .ctas", ".works"], { y: 18, opacity: 0, duration: 0.9, stagger: 0.1 }, 0.45)
    .from(".nav-in", { y: -14, opacity: 0, duration: 0.8 }, 0.2);
}

const scene = drawTower(document.querySelector("[data-tower]"), data.tests);
windowTips(scene, document.querySelector("[data-tip]"));
const tally = document.querySelector("[data-tally]");
let night;
const playHero = () => {
  night?.kill();
  tally.textContent = "Our demo repo as a building: one window per test, 30 in all. Hover a window.";
  night = playNight(scene, {
    still,
    onDone: () => {
      tally.textContent = `${fixed} fixed and proven, ${needs} still flickering: it needs you. Hover a window.`;
      night?.keepFlickering?.();
    },
  });
};
playHero();
document.querySelector("[data-replay]").addEventListener("click", playHero);

// The night, scrubbed by scroll.
buildBoard(document.querySelector("[data-board]"), data, { still });

// The sun comes up as the sunrise band scrolls past.
if (!still) {
  gsap.fromTo(
    "[data-sun]",
    { yPercent: 55 },
    { yPercent: -18, ease: "none", scrollTrigger: { trigger: ".sunrise", start: "top bottom", end: "bottom 40%", scrub: true } },
  );
}

buildProof(document.querySelector("[data-proof]"), data.tests, { still });
buildGate(document.querySelector("[data-pipe]"), data, { still });

// The report lies back on the desk, then comes up to be read.
if (!still) {
  gsap.fromTo(
    "[data-paper]",
    { rotateX: 26, y: 90, scale: 0.93 },
    { rotateX: 0, y: 0, scale: 1, ease: "none", scrollTrigger: { trigger: "[data-stage]", start: "top 95%", end: "top 30%", scrub: true } },
  );
}

// The same building in daylight, every window steady.
drawTower(document.querySelector("[data-day-tower]"), data.tests, { day: true });

// Copy the commands, without the comment lines.
for (const button of document.querySelectorAll("[data-copy]")) {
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

document.fonts?.ready.then(() => ScrollTrigger.refresh());
