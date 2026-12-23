/* The miro landing page. A static page: every number on it comes from two real runs on our demo
   project, a1-check (data/run.json, the hero, the relay and the proof chart) and the overnight shift
   overnight-2 (its report and log, copied into reports/). Nothing here talks to a server. */
import { buildProof } from "./site/proof.js";
import { drawTower, playNight, windowTips } from "./site/tower.js";

const { gsap, ScrollTrigger } = window;
gsap.registerPlugin(ScrollTrigger);
const still = !document.documentElement.classList.contains("js");
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const icon = (id) => `<svg class="ic"><use href="#i-${id}" /></svg>`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Smooth scrolling, the header, the headline ----------

let lenis = null;
if (!still && window.Lenis) {
  lenis = new window.Lenis({ lerp: 0.16, smoothWheel: true, syncTouch: false });
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((t) => lenis.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
}
function goTo(id) {
  const target = id === "#top" ? 0 : document.querySelector(id);
  if (target === null) return;
  if (lenis) lenis.scrollTo(target, { offset: id === "#top" ? 0 : -90 });
  else (target === 0 ? document.body : target).scrollIntoView({ behavior: still ? "auto" : "smooth" });
}
document.addEventListener("click", (e) => {
  const a = e.target.closest?.('a[href^="#"]');
  if (!a) return;
  e.preventDefault();
  if (a.hasAttribute("data-modal-close")) closeModal();
  goTo(a.getAttribute("href"));
});

const top = $("[data-top]");
const solid = () => top.classList.toggle("solid", globalThis.scrollY > 30);
solid();
addEventListener("scroll", solid, { passive: true });

function splitWords(el) {
  if (!el || still) return;
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType !== Node.TEXT_NODE) {
        walk(child);
        continue;
      }
      const parts = child.textContent.split(/(\s+)/).filter(Boolean).map((part) => {
        if (!part.trim()) return document.createTextNode(part);
        const s = document.createElement("span");
        s.className = "wd";
        s.textContent = part;
        return s;
      });
      child.replaceWith(...parts);
    }
  };
  walk(el);
}
splitWords($("[data-split]"));

// ---------- The hero: run a1-check as a tower at night ----------

const data = await fetch("/data/run.json").then((r) => r.json());
const flaky = data.tests.filter((t) => t.state !== "healthy").sort((a, b) => b.failures - a.failures);
const fixed = flaky.filter((t) => t.state === "fixed").length;
const needs = flaky.filter((t) => t.state === "needs").length;
for (const el of $$("[data-spend]")) el.textContent = `$${data.run.spendUsd.toFixed(4)}`;
for (const el of $$("[data-calls]")) el.textContent = String(data.run.calls);

$("[data-flaky-sum]").textContent = `${flaky.length} of ${data.tests.length}`;
$("[data-flaky-list]").innerHTML = flaky
  .map((t) => {
    const rate = Math.round((t.failures / t.runs) * 100);
    return `<li class="${t.state === "fixed" ? "ok" : "need"}"><span class="nm" title="${esc(t.name)}">${esc(t.name)}</span><span class="rt"><i style="width:${rate}%"></i></span><span class="pc">${rate}%</span></li>`;
  })
  .join("");
$("[data-donut]").style.setProperty("--k", (fixed / flaky.length).toFixed(3));
$("[data-fixed-n]").textContent = String(fixed);
$("[data-fixed-n2]").textContent = String(fixed);
$("[data-flaky-n]").textContent = String(flaky.length);
$("[data-needs-n]").textContent = String(needs);

if (!still) {
  gsap
    .timeline({ defaults: { ease: "power4.out" } })
    .from(".nav-in", { y: -14, opacity: 0, duration: 0.8 }, 0)
    .from(".hero h1 .wd", { yPercent: 60, opacity: 0, duration: 1.1, stagger: 0.07 }, 0.12)
    .from([".hero-sub", ".hero-ctas", ".hero .add", ".hero .hint", ".hero .fw"], { y: 18, opacity: 0, duration: 0.9, stagger: 0.08 }, 0.45)
    .from(".scene", { y: 60, opacity: 0, duration: 1.2 }, 0.7)
    .from(".float", { y: 36, opacity: 0, duration: 1, stagger: 0.12 }, 1);
  gsap.fromTo(".donut .val", { "--k": 0 }, { "--k": fixed / flaky.length, duration: 1.6, ease: "power2.out", delay: 1.5 });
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

// The header turns dark over the dark bands, so its links stay readable.
for (const band of $$(".stackband, .rules")) {
  ScrollTrigger.create({ trigger: band, start: "top 40px", end: "bottom 40px", onToggle: (st) => top.classList.toggle("dark", st.isActive) });
}

// ---------- A small helper: a rotating set of tabs with a progress bar ----------

/** Cycles through `count` items every `ms`, pausing while the pointer is over `root` or after a click. */
function rotator(root, count, ms, show) {
  let i = 0;
  let timer = 0;
  let paused = false;
  let visible = false;
  const set = (n, user = false) => {
    i = (n + count) % count;
    show(i, user);
    clearTimeout(timer);
    if (user) paused = true;
    if (!paused && visible && !still) timer = setTimeout(() => set(i + 1), ms);
  };
  root.addEventListener("pointerenter", () => { paused = true; clearTimeout(timer); root.classList.add("held"); });
  root.addEventListener("pointerleave", () => { paused = false; root.classList.remove("held"); set(i); });
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible) set(i);
    else clearTimeout(timer);
  }, { threshold: 0.35 }).observe(root);
  set(0);
  return { set };
}

// ---------- How it works: the relay ----------

const good = data.tests.find((t) => t.name === "saved user can be read back");
const causes = new Set(flaky.map((t) => t.cause)).size;
const AGENTS = [
  { name: "Runner", tag: "No AI", ic: "run", body: "Runs your whole test suite many times, each time in a new random order, and saves its progress after every batch.", log: `Ran all ${data.tests.length} tests ${data.run.reruns} times in random order. ${flaky.length} failed now and then.` },
  { name: "Triage", tag: "No AI", ic: "grid", body: "Groups tests that fail the same way, so one fix can solve several at once.", log: `${flaky.length} flaky tests, ${causes} different causes. The two cart tests share a cause, so one fix covers both.` },
  { name: "Detective", tag: "AI model · read only", ic: "search", body: "Reads the failing test, your code and the exact orders that failed, then names the real cause. It never changes a file.", log: `“${good.name}”: the test reads the user before saving has finished (a missing await).` },
  { name: "Fixer", tag: "Tirion or Omega · works on a copy", ic: "wrench", body: "Writes the smallest real fix in a separate copy of your project, never in your own files.", log: `Added the missing await in ${good.change.files.map((f) => f.split("/").at(-1)).join(", ")}. ${good.change.lines} lines changed.` },
  { name: "Gatekeeper", tag: "Three checks · can say no", ic: "shield", body: "Blocks shortcuts like skipping the test or waiting longer. A second AI must agree the fix is right, and SonarQube checks the code.", log: `No shortcuts. The second AI is ${good.reviewer}% sure it is right. Code quality OK.` },
  { name: "Verifier", tag: "Proof", ic: "repeat", body: "Runs the fixed test again and again, including the exact orders that failed before, and checks nothing else broke.", log: `Passed ${good.after} of ${good.runs} runs. Nothing else broke.` },
  { name: "Reporter", tag: "Waits for you", ic: "doc", body: "Writes the Morning Report, can open one pull request per fix, and then phones you. It never merges.", log: `Morning Report written: ${fixed} fixed, ${needs} needs you. Nothing merged.` },
];
const relay = $("[data-relay]");
const relayList = $(".relay-list", relay);
relayList.innerHTML = AGENTS.map(
  (a, i) => `<li><button type="button" role="tab" data-i="${i}"><span class="ri">${icon(a.ic)}</span><b>${a.name}</b><span class="rn">0${i + 1}</span></button></li>`,
).join("");
const relayBtns = $$("button", relayList);
const RELAY_MS = 4600;
const relayRot = rotator(relay, AGENTS.length, RELAY_MS, (i) => {
  const a = AGENTS[i];
  relayBtns.forEach((b, j) => {
    b.setAttribute("aria-selected", String(j === i));
    b.classList.toggle("done", j < i);
  });
  $("[data-rc-icon]").innerHTML = icon(a.ic);
  $("[data-rc-name]").textContent = a.name;
  $("[data-rc-tag]").textContent = a.tag;
  $("[data-rc-n]").textContent = `0${i + 1} / 0${AGENTS.length}`;
  $("[data-rc-body]").textContent = a.body;
  $("[data-rc-log]").innerHTML = `<span>run a1-check ›</span> ${esc(a.log)}`;
  const bar = $("[data-rc-bar]");
  bar.style.animation = "none";
  void bar.offsetWidth;
  bar.style.animation = still ? "none" : `rc-fill ${RELAY_MS}ms linear forwards`;
  if (!still) gsap.fromTo(".relay-card .rc-body, .relay-card .rc-log", { y: 10, opacity: 0 }, { y: 0, opacity: 1, duration: 0.5, stagger: 0.06, ease: "power3.out" });
});
relayBtns.forEach((b) => b.addEventListener("click", () => relayRot.set(+b.dataset.i, true)));

// ---------- The web app tour ----------

const TOUR = [
  { tab: "Add a repo", img: "/img/shots/app-add.webp", url: "127.0.0.1:4174", cap: "Paste a GitHub link or a folder on your computer. miro checks it and finds its test tool by itself.", w: 1920, h: 1200 },
  { tab: "Choose tonight's run", img: "/img/shots/app-start.webp", url: "127.0.0.1:4174/#repos", cap: "Find only, a full hunt, or an overnight shift. Pick how long, how often, and Tirion or Omega as the Fixer.", w: 1920, h: 1089 },
  { tab: "Watch the steps", img: "/img/shots/app-tonight.webp", url: "127.0.0.1:4174/#services", cap: "Six steps, one after another. Each shows a green tick when it is ready on your computer.", w: 1920, h: 2508 },
  { tab: "Read the report", img: "/img/shots/report-shift.webp", url: "reports/overnight-2.html", cap: "The Morning Report opens from the run. This one is our real seven-hour shift.", w: 1920, h: 1200 },
];
const tour = $("[data-tour]");
const tourView = $("[data-tour-view]");
$(".tour-tabs", tour).innerHTML = TOUR.map((t, i) => `<button type="button" role="tab" data-i="${i}"><span class="tn">${i + 1}</span>${t.tab}<i class="tp" aria-hidden="true"></i></button>`).join("");
tourView.innerHTML = TOUR.map((t, i) => `<img src="${t.img}" alt="${esc(t.cap)}" width="${t.w}" height="${t.h}" ${i ? 'loading="lazy"' : ""} data-i="${i}" />`).join("");
const tourBtns = $$(".tour-tabs button", tour);
const TOUR_MS = 5200;
const tourRot = rotator(tour, TOUR.length, TOUR_MS, (i) => {
  tourBtns.forEach((b, j) => {
    b.setAttribute("aria-selected", String(j === i));
    const p = $(".tp", b);
    p.style.animation = "none";
    void p.offsetWidth;
    p.style.animation = j === i && !still ? `rc-fill ${TOUR_MS}ms linear forwards` : "none";
  });
  $$("img", tourView).forEach((img, j) => img.classList.toggle("on", j === i));
  $("[data-tour-url]").textContent = TOUR[i].url;
  $("[data-tour-cap]").textContent = TOUR[i].cap;
});
tourBtns.forEach((b) => b.addEventListener("click", () => tourRot.set(+b.dataset.i, true)));

// ---------- The Morning Call ----------

// The briefing for shift overnight-2, word for word as shiftBriefing() in src/reporter/voiceBriefing.ts
// builds it from that shift's files (checked against callNow's briefingFor on the shift's own state).
const BRIEFING = [
  "Good morning. This is Miro with your night shift report.",
  "I worked through 10 of 10 check cycles overnight.",
  "One test is still flaky: the jobs test.",
  "I fixed and verified 6 flaky tests. Nothing was merged; the fixes are waiting for your review.",
  "By my estimate, that means about 285 fewer red builds a month.",
  "The full report is in the Miro app. Have a good day.",
];
const KEYS = {
  1: [{ who: "you", text: "Pressed 1" }, { who: "miro", replay: true }],
  2: [{ who: "you", text: "Pressed 2" }, { who: "miro", text: "I have sent the report link to your phone." }, { who: "sms", text: "miro: your night shift report → /reports/overnight-2.html" }],
  3: [
    { who: "you", text: "Why is the jobs test still flaky?" },
    { who: "miro", text: "The Fixer tried three times. Each fix was sent back by the checks, so I left it for you. The report shows every attempt." },
  ],
  9: [
    { who: "miro", text: "To approve, enter your 4 digit PIN." },
    { who: "you", text: "• • • •" },
    { who: "miro", text: "Press 1 to approve the verified fixes. Press 2 to cancel." },
    { who: "you", text: "Pressed 1" },
    { who: "miro", text: "Approved. Each pull request gets a note. Nothing was merged: merging stays with you." },
  ],
};
const phone = $("[data-phone]");
const lines = $("[data-ph-lines]");
const status = $("[data-ph-status]");
const playBtn = $("[data-ph-play]");
const soundBtn = $("[data-ph-sound]");
const wave = $("[data-ph-wave]");
wave.innerHTML = Array.from({ length: 28 }, (_, i) => `<i style="--i:${i}"></i>`).join("");
const canSpeak = "speechSynthesis" in window;
let sound = false;
let callId = 0;
let clock = 0;
if (!canSpeak) soundBtn.hidden = true;
lines.innerHTML = `<li class="idle">This is the call miro made after our seven-hour shift. Press play to hear it.</li>`;
soundBtn.addEventListener("click", () => {
  sound = !sound;
  soundBtn.setAttribute("aria-pressed", String(sound));
  $("span", soundBtn).textContent = sound ? "Sound on" : "Sound off";
  if (!sound && canSpeak) speechSynthesis.cancel();
});

/** Says one line: out loud when sound is on, otherwise for about as long as it would take to say. */
function say(text, id) {
  if (id !== callId) return Promise.resolve();
  phone.classList.add("talking");
  const done = () => phone.classList.remove("talking");
  if (sound && canSpeak) {
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.02;
      u.onend = u.onerror = () => { done(); resolve(); };
      speechSynthesis.speak(u);
    });
  }
  return wait(still ? 0 : Math.max(1300, text.length * 48)).then(done);
}
function addLine(cls, html) {
  const li = document.createElement("li");
  li.className = cls;
  li.innerHTML = html;
  lines.append(li);
  lines.scrollTo({ top: lines.scrollHeight, behavior: still ? "auto" : "smooth" });
  if (!still) gsap.from(li, { y: 12, opacity: 0, duration: 0.45, ease: "power3.out" });
  return li;
}
async function readBriefing(id) {
  for (const text of BRIEFING) {
    if (id !== callId) return;
    addLine("miro", esc(text));
    await say(text, id);
    await wait(still ? 0 : 260);
  }
}
function startClock() {
  const t0 = Date.now();
  clearInterval(clock);
  clock = setInterval(() => {
    const s = Math.floor((Date.now() - t0) / 1000);
    status.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }, 500);
}
async function playCall() {
  const id = ++callId;
  if (canSpeak) speechSynthesis.cancel();
  lines.innerHTML = "";
  phone.dataset.state = "ringing";
  status.textContent = "Incoming call…";
  $("span", playBtn).textContent = "Hang up";
  await wait(still ? 0 : 1900);
  if (id !== callId) return;
  phone.dataset.state = "live";
  startClock();
  await readBriefing(id);
  if (id !== callId) return;
  addLine("hint", "Press 1, 2, 3 or 9.");
  phone.dataset.state = "menu";
}
function hangUp() {
  callId++;
  if (canSpeak) speechSynthesis.cancel();
  clearInterval(clock);
  phone.dataset.state = "ended";
  phone.classList.remove("talking");
  status.textContent = "Call ended";
  $("span", playBtn).textContent = "Play the call again";
}
playBtn.addEventListener("click", () => (["ringing", "live", "menu", "busy"].includes(phone.dataset.state) ? hangUp() : playCall()));
for (const key of $$("[data-key]", phone)) {
  key.addEventListener("click", async () => {
    if (phone.dataset.state !== "menu") return;
    const id = callId;
    phone.dataset.state = "busy";
    for (const step of KEYS[key.dataset.key]) {
      if (id !== callId) return;
      if (step.replay) {
        await readBriefing(id);
      } else if (step.who === "miro") {
        addLine("miro", esc(step.text));
        await say(step.text, id);
      } else if (step.who === "sms") {
        addLine("sms", `<b>Text message</b>${esc(step.text)}`);
        await wait(still ? 0 : 900);
      } else {
        addLine("you", esc(step.text));
        await wait(still ? 0 : 700);
      }
    }
    if (id === callId) phone.dataset.state = "menu";
  });
}

// ---------- The overnight shift ----------

// From runs/overnight-2.jsonl (shift.cycle.done and shift.recheck): times in UTC, as in its report.
const CYCLES = [
  ["08:32", 6, 0],
  ["09:17", 0, 5],
  ["10:02", 0, 5],
  ["10:47", 0, 5],
  ["11:32", 0, 5],
  ["12:17", 0, 5],
  ["13:02", 0, 5],
  ["13:47", 0, 5],
  ["14:32", 0, 5],
  ["15:24", 0, 5],
];
const track = $("[data-cy-track]");
const detail = $("[data-cy-detail]");
track.innerHTML = CYCLES.map(([time, fixedN, checked], i) => {
  const dots = fixedN
    ? `${"<i class='d-fix'></i>".repeat(fixedN)}<i class='d-open'></i>`
    : `${"<i class='d-chk'></i>".repeat(checked)}<i class='d-open'></i>`;
  return `<a class="cy" role="listitem" href="/reports/overnight-2-c${i + 1}.html" target="_blank" rel="noopener" data-c="${i}" style="--c:${i}">
    <span class="cy-dots">${dots}</span><span class="cy-n">${i + 1}</span><span class="cy-t">${time}</span></a>`;
}).join("");
const cycleText = (i) => {
  const [time, fixedN, checked] = CYCLES[i];
  return i === 0
    ? `<b>Cycle 1 · ${time} UTC.</b> Found 7 flaky tests and fixed 6, each proven by 20 shuffled reruns. The jobs test was left for a person. <span>Open its report →</span>`
    : `<b>Cycle ${i + 1} · ${time} UTC.</b> Re-applied all ${checked} fixes (one covers both cart tests) and re-ran their tests: every one passed 20 of 20. No new flaky tests. <span>Open its report →</span>`;
};
for (const a of $$(".cy", track)) {
  const show = () => {
    detail.innerHTML = cycleText(+a.dataset.c);
    $$(".cy", track).forEach((x) => x.classList.toggle("on", x === a));
  };
  a.addEventListener("pointerenter", show);
  a.addEventListener("focus", show);
}
if (!still) {
  gsap.from(".cy", { y: 26, opacity: 0, duration: 0.6, stagger: 0.07, ease: "power3.out", scrollTrigger: { trigger: track, start: "top 80%", once: true } });
  gsap.from(".cy-dots i", { scale: 0, duration: 0.25, stagger: 0.012, ease: "back.out(3)", delay: 0.3, scrollTrigger: { trigger: track, start: "top 80%", once: true } });
  for (const el of $$("[data-count]")) {
    const n = +el.dataset.count;
    const o = { v: 0 };
    gsap.to(o, { v: n, duration: 1.4, ease: "power2.out", scrollTrigger: { trigger: el, start: "top 88%", once: true }, onUpdate: () => (el.textContent = String(Math.round(o.v))) });
  }
}

// ---------- Proof chart (run a1-check) ----------

buildProof($("[data-proof]"), data.tests, { still });

// ---------- How the report is made ----------

// Real lines from runs/overnight-2.jsonl, shortened only by leaving fields out.
const LOG = [
  `{"type":"shift.cycle.done","cycle":1,"flaky":7,"fixed":6,"unresolved":1}`,
  `{"type":"shift.recheck","cycle":2,"testIds":["…cart holds a single book","…cart holds a single pen"],"held":true,"passes":"20/20"}`,
  `{"type":"verify.done","passed":true,"totalRuns":20,"regressions":[]}`,
  `{"type":"shift.report.written","reportPath":"reports/overnight-2.md"}`,
];
const made = $("[data-made]");
const logEl = $("[data-made-log]");
const madeSteps = $$(".made-steps li", made);
const paint = (n) => {
  logEl.innerHTML = LOG.slice(0, n).map((l) => `<span class="ln">${esc(l)}</span>`).join("\n");
  madeSteps.forEach((s, i) => s.classList.toggle("on", i < n || (n === LOG.length && i === 3)));
};
if (still) paint(LOG.length);
else {
  paint(0);
  ScrollTrigger.create({
    trigger: made,
    start: "top 70%",
    once: true,
    onEnter: async () => {
      for (let n = 1; n <= LOG.length; n++) {
        paint(n);
        await wait(650);
      }
    },
  });
  gsap.fromTo(".made-paper", { rotateX: 20, y: 60, scale: 0.95 }, { rotateX: 0, y: 0, scale: 1, ease: "none", scrollTrigger: { trigger: ".made-art", start: "top 95%", end: "top 40%", scrub: true } });
}

// ---------- Setup ----------

const STEPS = [
  {
    t: "Get the code",
    d: "Clone miro and install it. Needs Node 22.18 or newer.",
    win: `# in PowerShell or Git Bash\ngit clone https://github.com/akkki007/miro.git\ncd miro\nnode --version     # v22.18 or newer\nnpm ci`,
    nix: `git clone https://github.com/akkki007/miro.git\ncd miro\nnode --version     # v22.18 or newer\nnpm ci`,
    note: "npm ci also installs the demo project, so you can try miro before pointing it at your own repo.",
  },
  {
    t: "Add your AI key",
    d: "Copy the settings file and put in one model key.",
    win: `copy .env.example .env\n# then open .env and set one of:\n#   OPENAI_API_KEY=sk-...\n#   OPENROUTER_API_KEY=...`,
    nix: `cp .env.example .env\n# then open .env and set one of:\n#   OPENAI_API_KEY=sk-...\n#   OPENROUTER_API_KEY=...`,
    note: ".env is ignored by git, so your key never leaves your computer. Only the model key is required.",
  },
  {
    t: "Add Tirion (optional)",
    d: "Install Sonar's Tirion CLI and miro uses it as the Fixer.",
    win: `# install Tirion from tirioncode.com, sign in, then check it:\ntirion doctor\n# miro picks it up by itself. To choose it explicitly, add to .env:\n#   NIGHTSHIFT_FIXER=tirion\n#   NIGHTSHIFT_TIRION_BIN=C:\\path\\to\\tirion.exe   (if not on PATH)`,
    nix: `# install Tirion from tirioncode.com, sign in, then check it:\ntirion doctor\n# miro picks it up by itself. To choose it explicitly, add to .env:\n#   NIGHTSHIFT_FIXER=tirion`,
    note: "Without Tirion, the Fixer runs on the Omega model agent. Every fix is still checked by the Gatekeeper and the Verifier.",
  },
  {
    t: "Check your computer",
    d: "One command tells you what is ready and what is missing.",
    win: `npm run nightshift -- doctor\n# also check the key is accepted (no run is started):\nnpm run nightshift -- doctor --online`,
    nix: `npm run nightshift -- doctor\n# also check the key is accepted (no run is started):\nnpm run nightshift -- doctor --online`,
    note: "Fix any line that says fail. A warning about Tirion or gh is fine.",
  },
  {
    t: "Open the web app",
    d: "Start it, open the page, paste your repo and press Start.",
    win: `npm run ui\n# open http://127.0.0.1:4174 in your browser\n# paste a GitHub link or a folder, pick a run, press Start`,
    nix: `npm run ui\n# open http://127.0.0.1:4174 in your browser\n# paste a GitHub link or a folder, pick a run, press Start`,
    note: "The web app only listens on your own computer. Runs keep going even if you close the page.",
  },
  {
    t: "Get the Morning Call (optional)",
    d: "Add Twilio to .env, then run the voice server behind a tunnel.",
    win: `# in .env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,\n#          TWILIO_FROM, NIGHTSHIFT_CALL_TO\nwinget install --id Cloudflare.cloudflared\ncloudflared tunnel --url http://127.0.0.1:4175\n# put the https address in .env as NIGHTSHIFT_VOICE_PUBLIC_URL\nnpm run voice\n# try it on a finished run:\nnpm run nightshift -- call`,
    nix: `# in .env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,\n#          TWILIO_FROM, NIGHTSHIFT_CALL_TO\nbrew install cloudflared\ncloudflared tunnel --url http://127.0.0.1:4175\n# put the https address in .env as NIGHTSHIFT_VOICE_PUBLIC_URL\nnpm run voice\n# try it on a finished run:\nnpm run nightshift -- call`,
    note: "Only the voice server (port 4175) goes through the tunnel, never the web app. The full guide is docs/Morning-Call-Setup.md.",
  },
];
let os = /Mac|Linux|X11/.test(navigator.userAgent) && !/Windows/.test(navigator.userAgent) ? "nix" : "win";
let stepI = 0;
let typing = 0;
const setup = $("[data-setup]");
const stepList = $(".setup-steps", setup);
const term = $("[data-term]");
stepList.innerHTML = STEPS.map(
  (s, i) => `<li><button type="button" role="tab" data-i="${i}"><span class="sn">${i + 1}</span><span class="st"><b>${s.t}</b><small>${s.d}</small></span></button></li>`,
).join("");
const stepBtns = $$("button", stepList);
const highlight = (text) =>
  text
    .split("\n")
    .map((l) => (l.trim().startsWith("#") ? `<span class="c">${esc(l)}</span>` : esc(l).replace(/ {2,}(#.*)$/, (_, c) => `  <span class="c">${c}</span>`)))
    .join("\n");
async function showStep(i) {
  stepI = i;
  const id = ++typing;
  stepBtns.forEach((b, j) => {
    b.setAttribute("aria-selected", String(j === i));
    b.classList.toggle("done", j < i);
  });
  const s = STEPS[i];
  $("[data-term-title]").textContent = `Step ${i + 1} · ${s.t}`;
  $("[data-term-note]").textContent = s.note;
  const text = s[os];
  if (still) {
    term.innerHTML = highlight(text);
    return;
  }
  for (let n = 0; n <= text.length; n += 3) {
    if (id !== typing) return;
    term.innerHTML = `${highlight(text.slice(0, n))}<span class="caret"></span>`;
    await wait(12);
  }
  if (id === typing) term.innerHTML = `${highlight(text)}<span class="caret"></span>`;
}
stepBtns.forEach((b) => b.addEventListener("click", () => showStep(+b.dataset.i)));
const osBtns = $$("[data-os-pick]");
const pickOs = (v) => {
  os = v;
  osBtns.forEach((b) => b.setAttribute("aria-checked", String(b.dataset.osPick === v)));
  showStep(stepI);
};
osBtns.forEach((b) => b.addEventListener("click", () => pickOs(b.dataset.osPick)));
pickOs(os);
$("[data-term-copy]").addEventListener("click", async (e) => {
  const commands = STEPS[stepI][os]
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => l.replace(/ {2,}#.*$/, ""))
    .join("\n");
  await copy(commands, e.currentTarget);
});

async function copy(text, button) {
  const label = $("span", button) ?? button;
  try {
    await navigator.clipboard.writeText(text);
    label.textContent = "Copied";
  } catch {
    label.textContent = "Press Ctrl+C";
  }
  setTimeout(() => (label.textContent = "Copy"), 1800);
}

// ---------- The pop-up for a pasted repo ----------

const modal = $("[data-modal]");
let lastFocus = null;
function openModal(repo) {
  $("[data-modal-repo]").textContent = repo || "https://github.com/you/repo";
  lastFocus = document.activeElement;
  modal.hidden = false;
  document.documentElement.classList.add("modal-open");
  lenis?.stop();
  if (!still) {
    gsap.fromTo(".modal-bg", { opacity: 0 }, { opacity: 1, duration: 0.3 });
    gsap.fromTo(".modal-card", { y: 30, scale: 0.97, opacity: 0 }, { y: 0, scale: 1, opacity: 1, duration: 0.5, ease: "power3.out" });
  }
  $(".modal-x").focus();
}
function closeModal() {
  if (modal.hidden) return;
  modal.hidden = true;
  document.documentElement.classList.remove("modal-open");
  lenis?.start();
  lastFocus?.focus?.();
}
$("#add-form").addEventListener("submit", (e) => {
  e.preventDefault();
  openModal($("#source").value.trim());
});
for (const el of $$("[data-modal-close]")) if (el.tagName !== "A") el.addEventListener("click", closeModal);
document.addEventListener("keydown", (e) => {
  if (modal.hidden) return;
  if (e.key === "Escape") closeModal();
  if (e.key === "Tab") {
    const f = $$("button, a[href]", modal).filter((x) => x.offsetParent);
    const first = f[0];
    const last = f.at(-1);
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});
$("[data-modal-copy]").addEventListener("click", (e) => copy($("[data-modal-repo]").textContent, e.currentTarget));

// ---------- FAQ and scroll reveals ----------

for (const d of $$(".qa details")) {
  d.addEventListener("toggle", () => {
    if (d.open) for (const other of $$(".qa details")) if (other !== d) other.open = false;
  });
}

if (!still) {
  for (const el of $$(".head, .where-copy, .where-flow li, .call-copy, .phone-wrap, .shift-kpis > div, .relay-in, .tour-in, .made-steps li, .rules-in > div, .rule-cloud li, .setup-in, .qa details, .chips li, .close-in, .shift-foot > *")) {
    gsap.from(el, { y: 26, opacity: 0, duration: 0.9, ease: "power3.out", scrollTrigger: { trigger: el, start: "top 90%", once: true } });
  }
}
document.fonts?.ready.then(() => ScrollTrigger.refresh()).catch(() => {});
