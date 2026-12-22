// The demo repo drawn as an office tower: one window per test, 30 in all. Flaky tests flicker,
// failing at their real rate from run a1-check, until the night shift reaches their floor.
const { gsap } = window;

const C = Math.cos(Math.PI / 6);
const S = 0.5;
const NS = "http://www.w3.org/2000/svg";

// Isometric projection: x runs down-right, y down-left, z up.
const P = (x, y, z) => [(x - y) * C, (x + y) * S - z];
const pts = (...ps) => ps.map((p) => P(...p).map((n) => n.toFixed(1)).join(",")).join(" ");

const W = 150;
const D = 150;
const LOBBY = 50;
const FLOOR = 54;
const FLOORS = 5;
const H = LOBBY + FLOOR * FLOORS;
const WIN = 30;
const STEP = 42;
const MARGIN = 18;

// Where the flaky tests sit: [floor, slot]. Slots 0-2 face left, 3-5 face right.
const PLACES = {
  "discounted order total is always positive": [1, 3],
  "default theme is light": [2, 0],
  "status service becomes ready after connecting": [2, 5],
  "saved user can be read back": [3, 4],
  "cart holds a single book": [4, 1],
  "cart holds a single pen": [4, 2],
  "background job completes": [5, 4],
};

function el(tag, attrs = {}, parent) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.append(node);
  return node;
}

/** A box's two visible walls and its top, as polygons. */
function box(g, x0, y0, x1, y1, z0, z1, cls, top = true) {
  el("polygon", { class: `${cls} wl`, points: pts([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]) }, g);
  el("polygon", { class: `${cls} wr`, points: pts([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]) }, g);
  if (top) el("polygon", { class: `${cls} wt`, points: pts([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]) }, g);
}

/** Lays the 30 tests out on five floors of six windows, flaky ones where PLACES puts them. */
function seat(tests) {
  const slots = Array.from({ length: FLOORS * 6 }, () => null);
  const rest = [];
  for (const t of tests) {
    const at = PLACES[t.name];
    if (at) slots[(at[0] - 1) * 6 + at[1]] = t;
    else rest.push(t);
  }
  for (let i = 0; i < slots.length; i++) if (!slots[i]) slots[i] = rest.shift();
  return slots;
}

function windowPoints(floor, slot) {
  const z0 = LOBBY + (floor - 1) * FLOOR + 12;
  const z1 = z0 + WIN;
  if (slot < 3) {
    const x0 = MARGIN + slot * STEP;
    return pts([x0, D, z0], [x0 + WIN, D, z0], [x0 + WIN, D, z1], [x0, D, z1]);
  }
  const y1 = D - MARGIN - (slot - 3) * STEP;
  return pts([W, y1, z0], [W, y1 - WIN, z0], [W, y1 - WIN, z1], [W, y1, z1]);
}

/** Draws the scene into `svg`. Returns the parts the night sequence animates. */
export function drawTower(svg, tests, { day = false } = {}) {
  svg.setAttribute("viewBox", "-300 -430 600 650");
  svg.classList.add("iso", day ? "iso-day" : "iso-night");
  svg.replaceChildren();

  // A soft glow around the moon (or the sun, by day).
  const id = day ? "glow-day" : "glow-night";
  const grad = el("radialGradient", { id }, el("defs", {}, svg));
  el("stop", { offset: "0", "stop-color": day ? "#ffc65e" : "#fff4d6", "stop-opacity": day ? "0.55" : "0.38" }, grad);
  el("stop", { offset: "1", "stop-color": day ? "#ffc65e" : "#fff4d6", "stop-opacity": "0" }, grad);

  const sky = el("g", { class: "skyline" }, svg);
  if (!day) {
    const stars = el("g", { class: "stars" }, sky);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 40; i++) {
      el("circle", { cx: (-290 + rnd() * 580).toFixed(1), cy: (-425 + rnd() * 250).toFixed(1), r: (0.7 + rnd() * 1.1).toFixed(2), style: `--d:${(rnd() * 4).toFixed(2)}s` }, stars);
    }
  }
  const orb = el("g", { class: "orb" }, sky);
  el("circle", { cx: 205, cy: -350, r: 92, fill: `url(#${id})` }, orb);
  el("circle", { cx: 205, cy: -350, r: 27, class: "disc" }, orb);

  // The ground: a plaza and a fading grid.
  const ground = el("g", { class: "ground" }, svg);
  for (let i = -6; i <= 9; i++) {
    const fade = Math.max(0, 1 - Math.abs(i - 1.5) / 8.5).toFixed(2);
    el("polyline", { points: pts([i * 50, -300, 0], [i * 50, 450, 0]), style: `opacity:${fade}` }, ground);
    el("polyline", { points: pts([-300, i * 50, 0], [450, i * 50, 0]), style: `opacity:${fade}` }, ground);
  }
  el("polygon", { class: "plaza", points: pts([-40, -40, 0], [W + 40, -40, 0], [W + 40, D + 40, 0], [-40, D + 40, 0]) }, ground);
  el("polygon", { class: "shade", points: pts([0, D, 0], [W, D, 0], [W - 34, D + 190, 0], [-34, D + 190, 0]) }, ground);

  // Neighbours, paler the further back they stand, with a few lights still on.
  const far = el("g", { class: "far" }, svg);
  const block = (x0, y0, x1, y1, h, cls, seed) => {
    const g = el("g", { class: cls }, far);
    box(g, x0, y0, x1, y1, 0, h, "nb");
    const lit = el("g", { class: "farwin" }, g);
    let n = seed;
    for (let z = 26; z + 18 < h - 10; z += 34) {
      for (let x = x0 + 12; x + 14 <= x1 - 10; x += 26) {
        if ((n = (n * 7 + 3) % 11) < 6) el("polygon", { points: pts([x, y1, z], [x + 14, y1, z], [x + 14, y1, z + 16], [x, y1, z + 16]) }, lit);
      }
      for (let y = y1 - 12; y - 14 >= y0 + 10; y -= 26) {
        if ((n = (n * 7 + 3) % 11) < 5) el("polygon", { points: pts([x1, y, z], [x1, y - 14, z], [x1, y - 14, z + 16], [x1, y, z + 16]) }, lit);
      }
    }
  };
  block(-215, -250, -105, -150, 340, "far2", 2);
  block(215, -150, 315, -60, 230, "far1", 5);
  block(-250, 30, -160, 120, 110, "far1", 9);

  // The tower, floor by floor so each can rise on its own.
  const tower = el("g", { class: "tower" }, svg);
  const floors = [];
  const lobby = el("g", { class: "floor" }, tower);
  box(lobby, 0, 0, W, D, 0, LOBBY, "body", false);
  el("polygon", { class: "door", points: pts([58, D, 0], [92, D, 0], [92, D, 36], [58, D, 36]) }, lobby);
  el("polygon", { class: "foyer", points: pts([W, D - 16, 8], [W, 16, 8], [W, 16, 36], [W, D - 16, 36]) }, lobby);
  floors.push(lobby);

  const seats = seat(tests);
  const windows = [];
  for (let f = 1; f <= FLOORS; f++) {
    const g = el("g", { class: "floor" }, tower);
    const z0 = LOBBY + (f - 1) * FLOOR;
    box(g, 0, 0, W, D, z0, z0 + FLOOR, "body", f === FLOORS);
    for (let s = 0; s < 6; s++) {
      const test = seats[(f - 1) * 6 + s];
      const w = el("polygon", { class: "w", points: windowPoints(f, s), tabindex: "-1" }, g);
      windows.push({ el: w, test, floor: f });
    }
    floors.push(g);
  }

  // The roof: parapet, a plant room and the clock sign.
  const roof = el("g", { class: "floor roof" }, tower);
  el("polygon", { class: "well", points: pts([8, 8, H], [W - 8, 8, H], [W - 8, D - 8, H], [8, D - 8, H]) }, roof);
  box(roof, 92, 18, 132, 58, H, H + 22, "plant");
  const signY = 96;
  for (const x of [34, 112]) el("polyline", { class: "leg", points: pts([x, signY, H], [x, signY, H + 12]) }, roof);
  el("polygon", { class: "sign", points: pts([18, signY, H + 12], [128, signY, H + 12], [128, signY, H + 58], [18, signY, H + 58]) }, roof);
  const [tx, ty] = P(73, signY, H + 23);
  const clock = el("text", { class: "clock", transform: `matrix(${C.toFixed(4)} ${S} 0 1 ${tx.toFixed(1)} ${ty.toFixed(1)})`, "text-anchor": "middle" }, roof);
  setTime(clock, day ? "07:00" : "23:00");
  floors.push(roof);

  // The night shift: a light that climbs the front corner, and a sweep across each floor.
  const shift = el("g", { class: "shift" }, svg);
  const [, baseY] = P(W, D, 0);
  const path = el("line", { class: "trail", x1: 0, x2: 0, y1: baseY, y2: baseY }, shift);
  const scans = [];
  for (let f = 1; f <= FLOORS; f++) {
    const z0 = LOBBY + (f - 1) * FLOOR;
    const g = el("g", { class: "scan" }, shift);
    el("polygon", { points: pts([0, D, z0], [W, D, z0], [W, D, z0 + FLOOR], [0, D, z0 + FLOOR]) }, g);
    el("polygon", { points: pts([W, 0, z0], [W, D, z0], [W, D, z0 + FLOOR], [W, 0, z0 + FLOOR]) }, g);
    scans.push(g);
  }
  const agent = el("g", { class: "agent" }, shift);
  el("circle", { r: 13, class: "glow" }, agent);
  el("circle", { r: 4.5, class: "core" }, agent);
  agent.setAttribute("transform", `translate(0 ${baseY})`);

  return { svg, floors, windows, scans, agent, path, clock, baseY, orb };
}

/** Height on screen of the front corner at the middle of a floor. */
const floorY = (baseY, f) => baseY - (LOBBY + (f - 1) * FLOOR + FLOOR / 2);

// Clock text with a proportional colon: tabular figures keep the digits still while it ticks.
function setTime(clock, hhmm) {
  const [h, m] = hhmm.split(":");
  const colon = document.createElementNS(NS, "tspan");
  colon.setAttribute("class", "cc");
  colon.textContent = ":";
  clock.replaceChildren(h, colon, m);
}
const fmt = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

/** Random flashes of red at the test's real failure rate, until stopped. */
function flicker(node, rate) {
  let timer = 0;
  let live = true;
  const tick = () => {
    if (!live) return;
    const r = Math.random();
    if (r < rate) {
      node.classList.add("fail");
      setTimeout(() => node.classList.remove("fail"), 140 + Math.random() * 260);
    } else if (r < rate + 0.07) {
      node.classList.add("off");
      setTimeout(() => node.classList.remove("off"), 60 + Math.random() * 70);
    }
    timer = setTimeout(tick, 240 + Math.random() * 560);
  };
  timer = setTimeout(tick, Math.random() * 500);
  return () => {
    live = false;
    clearTimeout(timer);
    node.classList.remove("fail", "off");
  };
}

/**
 * The night in about ten seconds: the tower rises, its lights come on, the flaky windows flicker,
 * then the night shift climbs floor by floor and fixes them. One is left for a person.
 */
export function playNight(scene, { still = false, onDone } = {}) {
  const { floors, windows, scans, agent, path, clock, baseY, orb } = scene;
  const stops = new Map();
  const settle = (w) => {
    stops.get(w)?.();
    stops.delete(w);
  };
  const flaky = windows.filter((w) => w.test.state !== "healthy");
  const finish = (w) => {
    if (w.test.state === "fixed") {
      settle(w);
      w.el.classList.add("ok");
    } else w.el.classList.add("needs");
  };

  for (const w of windows) w.el.classList.remove("ok", "needs", "fixed", "fail", "off", "dim");
  if (still) {
    flaky.forEach(finish);
    for (const w of flaky) if (w.test.state === "needs") w.el.classList.add("fail");
    setTime(clock, "07:00");
    onDone?.();
    return { kill() {} };
  }

  for (const w of windows) w.el.classList.add("dim");
  const tl = gsap.timeline({ onComplete: () => onDone?.() });
  tl.from(floors, { y: 46, opacity: 0, duration: 0.8, stagger: 0.09, ease: "power3.out" }, 0.1);
  const order = gsap.utils.shuffle([...windows]);
  order.forEach((w, i) => tl.call(() => w.el.classList.remove("dim"), [], 0.9 + i * 0.028));
  tl.call(() => flaky.forEach((w) => stops.set(w, flicker(w.el, w.test.failures / w.test.runs))), [], 1.8);

  const time = { m: 0 };
  const start = 2.6;
  const per = 1.25;
  tl.to(time, { m: 480, duration: per * FLOORS + 0.6, ease: "none", onUpdate: () => setTime(clock, fmt(23 * 60 + time.m)) }, start);
  for (let f = 1; f <= FLOORS; f++) {
    const at = start + (f - 1) * per;
    const y = floorY(baseY, f);
    tl.to(agent, { attr: { transform: `translate(0 ${y})` }, duration: per * 0.55, ease: "power2.inOut" }, at);
    tl.to(path, { attr: { y2: y }, duration: per * 0.55, ease: "power2.inOut" }, at);
    tl.fromTo(scans[f - 1], { opacity: 0 }, { opacity: 1, duration: 0.25, yoyo: true, repeat: 1, ease: "sine.inOut" }, at + per * 0.45);
    for (const w of flaky.filter((x) => x.floor === f)) {
      tl.call(() => {
        if (w.test.state === "fixed") {
          settle(w);
          w.el.classList.add("fixed");
          gsap.delayedCall(0.9, () => w.el.classList.replace("fixed", "ok"));
        } else w.el.classList.add("needs");
      }, [], at + per * 0.62);
    }
  }
  tl.to(agent, { opacity: 0, duration: 0.6 }, start + FLOORS * per + 0.2);
  tl.to(path, { opacity: 0, duration: 0.6 }, "<");
  tl.to(orb, { opacity: 0.55, duration: 1.6 }, "<");
  tl.call(() => setTime(clock, "07:00"));

  return {
    tl,
    kill() {
      tl.kill();
      for (const stop of stops.values()) stop();
      stops.clear();
      gsap.set([...floors, agent, path, orb, ...scans], { clearProps: "all" });
      agent.setAttribute("transform", `translate(0 ${baseY})`);
      path.setAttribute("y2", baseY);
    },
    keepFlickering() {
      for (const w of flaky) if (w.test.state === "needs" && !stops.has(w)) stops.set(w, flicker(w.el, w.test.failures / w.test.runs));
    },
  };
}

/** Hover or focus a window to read which test it is and how it did. */
export function windowTips(scene, tip) {
  const show = (w, x, y) => {
    const t = w.test;
    tip.querySelector("[data-file]").textContent = t.file;
    tip.querySelector("[data-name]").textContent = t.name;
    tip.querySelector("[data-how]").textContent =
      t.state === "healthy"
        ? `Passed all ${t.runs} runs.`
        : t.state === "fixed"
          ? `Failed ${t.failures} of ${t.runs} runs. After the fix: ${t.after} of ${t.runs} passed.`
          : `Failed ${t.failures} of ${t.runs} runs. Three fixes were tried and none worked. Needs you.`;
    tip.hidden = false;
    const box = tip.parentElement.getBoundingClientRect();
    tip.style.left = `${Math.min(x - box.left + 14, box.width - tip.offsetWidth - 8)}px`;
    tip.style.top = `${y - box.top + 16}px`;
  };
  for (const w of scene.windows) {
    w.el.addEventListener("pointermove", (e) => show(w, e.clientX, e.clientY));
    w.el.addEventListener("pointerleave", () => (tip.hidden = true));
  }
}
