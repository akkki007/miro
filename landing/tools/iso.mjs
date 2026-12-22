/**
 * Draws the landing page's isometric art: the hero slab (written into index.html between the
 * hero-art markers) and the four step drawings (img/step-1.svg … step-4.svg).
 *
 *   node tools/iso.mjs
 *
 * Isometric projection: x runs right-down, y runs left-down, z runs up.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const C = Math.cos(Math.PI / 6);
const S = 0.5;
const r2 = (n) => Math.round(n * 100) / 100;

/** A point in space → [screenX, screenY]. */
const P = (x, y, z = 0) => [r2((x - y) * C), r2((x + y) * S - z)];
const pts = (list) => list.map((p) => P(...p).join(",")).join(" ");
const poly = (list, attrs) => `<polygon points="${pts(list)}" ${attrs}/>`;
const line = (a, b, attrs) => {
  const [x1, y1] = P(...a);
  const [x2, y2] = P(...b);
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${attrs}/>`;
};

/** The three faces of a box a viewer sees: top, left (facing +y) and right (facing +x). */
function boxFaces(x, y, z, w, d, h) {
  const t = z + h;
  return {
    top: [[x, y, t], [x + w, y, t], [x + w, y + d, t], [x, y + d, t]],
    left: [[x, y + d, t], [x + w, y + d, t], [x + w, y + d, z], [x, y + d, z]],
    right: [[x + w, y, t], [x + w, y + d, t], [x + w, y + d, z], [x + w, y, z]],
  };
}

function box(b, { top, left, right, stroke, width = 1 }) {
  const f = boxFaces(...b);
  const s = stroke ? ` stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round"` : "";
  return [poly(f.left, `fill="${left}"${s}`), poly(f.right, `fill="${right}"${s}`), poly(f.top, `fill="${top}"${s}`)].join("");
}

/** A circle lying flat at height z: an ellipse 1.22 r wide and 0.71 r tall. */
const flatDot = (x, y, z, r, attrs) => {
  const [cx, cy] = P(x, y, z);
  return `<ellipse cx="${cx}" cy="${cy}" rx="${r2(r * Math.SQRT2 * C)}" ry="${r2(r * Math.SQRT2 * S)}" ${attrs}/>`;
};

/** Text lying on the floor plane, reading along +x or along −y. */
function flatText(x, y, z, text, along, attrs) {
  const [tx, ty] = P(x, y, z);
  const m = along === "x" ? `${r2(C)} ${S} ${r2(-C)} ${S}` : `${r2(C)} ${-S} ${r2(C)} ${S}`;
  return `<text transform="matrix(${m} ${tx} ${ty})" ${attrs}>${text}</text>`;
}

/** Text standing on a wall: the left wall reads along +x, the right wall along −y. */
function wallText(x, y, z, text, wall, attrs) {
  const [tx, ty] = P(x, y, z);
  const m = wall === "left" ? `${r2(C)} ${S} 0 1` : `${r2(C)} ${-S} 0 1`;
  return `<text transform="matrix(${m} ${tx} ${ty})" ${attrs}>${text}</text>`;
}

/** Bounds of a set of projected points, padded, as a viewBox. */
function viewBox(points, pad) {
  const xs = points.map((p) => P(...p)[0]);
  const ys = points.map((p) => P(...p)[1]);
  const minX = Math.min(...xs) - pad;
  const minY = Math.min(...ys) - pad;
  return `${r2(minX)} ${r2(minY)} ${r2(Math.max(...xs) - minX + pad)} ${r2(Math.max(...ys) - minY + pad)}`;
}

/** A seeded shuffle, so the art is the same on every build. */
function seeded(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

// ---------- Hero: the suite as a glowing slab, the proof floating above it ----------

function hero() {
  const W = 250;
  const H = 30;
  const LIFT = 150;
  const grid = (z, cls, failed) => {
    const out = [];
    let i = 0;
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 5; col++) {
        const x = 42 + col * 41.5;
        const y = 55 + row * 47;
        out.push(flatDot(x, y, z, 7.2, `class="${cls}${failed.has(i) ? " f" : ""}" style="--i:${i}"`));
        i++;
      }
    }
    return out.join("");
  };
  // Detection's 8 failures of 20 for "cart holds a single book", at seeded places.
  const rnd = seeded(48213);
  const failed = new Set();
  while (failed.size < 8) failed.add(Math.floor(rnd() * 20));

  const base = boxFaces(0, 0, 0, W, W, H);
  const top = base.top;
  const plane = top.map(([x, y]) => [x, y, H + LIFT]);
  const corners = [0, 1, 2, 3].map((k) => line([top[k][0], top[k][1], H], plane[k], 'class="pillar"')).join("");
  const label = 'class="lbl"';
  const art = [
    `<defs>
  <linearGradient id="hs-top" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6f88ff" stop-opacity=".95"/><stop offset=".55" stop-color="#3f5cff" stop-opacity=".92"/><stop offset="1" stop-color="#9fb4ff" stop-opacity=".95"/></linearGradient>
  <linearGradient id="hs-left" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a63ff"/><stop offset="1" stop-color="#1f33c9"/></linearGradient>
  <linearGradient id="hs-right" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7d93ff"/><stop offset="1" stop-color="#3349e6"/></linearGradient>
  <radialGradient id="hs-glow"><stop offset="0" stop-color="#9db2ff" stop-opacity=".75"/><stop offset=".55" stop-color="#4d6bff" stop-opacity=".28"/><stop offset="1" stop-color="#2440ff" stop-opacity="0"/></radialGradient>
  <filter id="hs-blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.2"/></filter>
</defs>`,
    // Floor guides: a wide outline around the slab, like a plinth drawn in light.
    poly([[-70, -70, 0], [W + 70, -70, 0], [W + 70, W + 70, 0], [-70, W + 70, 0]], 'class="guide"'),
    poly([[-150, -150, 0], [W + 150, -150, 0], [W + 150, W + 150, 0], [-150, W + 150, 0]], 'class="guide faint"'),
    (() => {
      const [cx, cy] = P(W / 2, W / 2, 0);
      return `<ellipse cx="${cx}" cy="${cy + 10}" rx="${r2(W * 1.25)}" ry="${r2(W * 0.62)}" fill="url(#hs-glow)"/>`;
    })(),
    `<g class="slab">`,
    poly(base.left, 'fill="url(#hs-left)"'),
    poly(base.right, 'fill="url(#hs-right)"'),
    poly(base.top, 'fill="url(#hs-top)" class="slab-top"'),
    poly(base.top, 'fill="none" class="rim"'),
    line(base.left[0], base.left[1], 'class="edge"'),
    line(base.right[0], base.right[1], 'class="edge"'),
    line(base.left[1], base.left[2], 'class="edge"'),
    grid(H, "run", failed),
    wallText(16, W, H / 2 - 3, "TEST SUITE · 30 TESTS", "left", label),
    wallText(W, W - 16, H / 2 - 3, "BEFORE · 8 OF 20 FAILED", "right", label),
    `</g>`,
    corners,
    `<g class="float">`,
    poly(plane, 'class="glass"'),
    poly(plane.map(([x, y, z]) => [x, y, z]), 'class="glass-rim"'),
    grid(H + LIFT, "proof", new Set()),
    flatText(16, -10, H + LIFT, "AFTER THE FIX", "x", label),
    flatText(-10, W - 16, H + LIFT, "20 OF 20 PASSED", "y", label),
    `</g>`,
  ].join("\n");
  const vb = viewBox([[-40, -40, 0], [W + 40, -40, 0], [W + 40, W + 40, 0], [-40, W + 40, 0], [0, 0, H + LIFT + 18]], 4);
  return `<svg class="hero-art" viewBox="${vb}" role="img" aria-label="A glowing slab, the test suite, with 20 run dots on top, 8 of them red. Above it floats a glass plane with 20 dots that light up green: after the fix, 20 of 20 reruns passed.">
${art}
</svg>`;
}

// ---------- The four step drawings ----------

const INK = "#8b97c9";
const WHITE = "#ffffff";
const SOFT = "#f3f5fd";
const SHADE = "#e6eafa";
const ACCENT_TOP = "#d6deff";
const BLUE = "#3354ff";
const RED = "#ec5b4f";
const GREEN = "#35b27d";

const line1 = `stroke="${INK}" stroke-width="1.1" fill="none" stroke-linecap="round"`;
const dashed = `stroke="${INK}" stroke-width="1" fill="none" stroke-dasharray="3 3"`;
const svg = (vb, body, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" role="img" aria-label="${label}">${body}</svg>\n`;

/** 01: the suite, rerun again and again; one plate has a failure. */
function stepReruns() {
  const plates = [];
  const all = [];
  for (let k = 0; k < 5; k++) {
    const z = k * 17;
    const b = [0, 0, z, 120, 120, 6];
    all.push(...Object.values(boxFaces(...b)).flat());
    const last = k === 4;
    plates.push(box(b, { top: last ? ACCENT_TOP : WHITE, left: SOFT, right: SHADE, stroke: INK, width: 1.1 }));
  }
  const dots = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 5; c++) {
      const i = r * 5 + c;
      dots.push(flatDot(16 + c * 22, 18 + r * 28, 4 * 17 + 6, 4, `fill="${i === 7 || i === 13 ? RED : BLUE}" opacity="${i === 7 || i === 13 ? 1 : 0.75}"`));
    }
  }
  return svg(viewBox(all, 10), plates.join("") + dots.join(""), "Five thin plates stacked, the suite rerun five times; the top plate shows 20 run dots, two of them red.");
}

/** 02: following the trail from the failing test to the cause. */
function stepTrace() {
  const cubes = [
    [0, 0, 84],
    [104, 0, 84],
    [104, 104, 18],
    [208, 104, 18],
  ];
  const s = 34;
  const all = cubes.flatMap(([x, y, z]) => Object.values(boxFaces(x, y, z, s, s, s)).flat());
  const mid = (x, y, z) => [x + s / 2, y + s / 2, z + s / 2];
  const links = [
    line([cubes[0][0] + s, cubes[0][1] + s / 2, cubes[0][2] + s / 2], [cubes[1][0], cubes[1][1] + s / 2, cubes[1][2] + s / 2], line1),
    line(mid(...cubes[1]).map((v, i) => (i === 2 ? cubes[1][2] : v)), [cubes[1][0] + s / 2, cubes[1][1] + s / 2, cubes[2][2] + s / 2], dashed),
    line([cubes[1][0] + s / 2, cubes[1][1] + s / 2, cubes[2][2] + s / 2], [cubes[2][0] + s / 2, cubes[2][1], cubes[2][2] + s / 2], line1),
    line([cubes[2][0] + s, cubes[2][1] + s / 2, cubes[2][2] + s / 2], [cubes[3][0], cubes[3][1] + s / 2, cubes[3][2] + s / 2], line1),
  ].join("");
  const joints = [
    [cubes[1][0] + s / 2, cubes[1][1] + s / 2, cubes[2][2] + s / 2],
  ]
    .map(([x, y, z]) => {
      const [cx, cy] = P(x, y, z);
      return `<circle cx="${cx}" cy="${cy}" r="2.6" fill="${INK}"/>`;
    })
    .join("");
  const drawn = cubes
    .map(([x, y, z], i) => {
      const cause = i === 3;
      return box([x, y, z, s, s, s], { top: cause ? ACCENT_TOP : WHITE, left: SOFT, right: SHADE, stroke: INK, width: 1.1 }) + (cause ? flatDot(x + s / 2, y + s / 2, z + s, 6, `fill="${BLUE}"`) : "");
    })
    .join("");
  return svg(viewBox(all, 12), links + joints + drawn, "Four boxes joined by lines, a trail from the failing test down to the cause, which is marked in blue.");
}

/** 03: many possible changes, one real fix gets in. */
function stepGate() {
  const base = [0, 0, 0, 132, 132, 34];
  const all = [...Object.values(boxFaces(...base)).flat()];
  const out = [box(base, { top: WHITE, left: SOFT, right: SHADE, stroke: INK, width: 1.1 })];
  const slot = [[50, 50, 34], [82, 50, 34], [82, 82, 34], [50, 82, 34]];
  out.push(poly(slot, `fill="${ACCENT_TOP}" stroke="${INK}" stroke-width="1"`));
  const s = 18;
  const cubes = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) cubes.push([8 + c * 44, 8 + r * 44, 118, r * 3 + c]);
  for (const [x, y, z, i] of cubes) {
    all.push(...Object.values(boxFaces(x, y, z, s, s, s)).flat());
    const real = i === 4;
    if (real) out.push(line([x + s / 2, y + s / 2, z], [x + s / 2, y + s / 2, 34], dashed));
    const cube = box([x, y, z, s, s, s], real ? { top: BLUE, left: "#2a44e0", right: "#5b74ff", stroke: "#1f33c9", width: 1 } : { top: WHITE, left: SOFT, right: SHADE, stroke: INK, width: 1 });
    out.push(real ? cube : `<g opacity=".5">${cube}</g>`);
  }
  return svg(viewBox(all, 12), out.join(""), "Nine small cubes float over a box. Eight are pale and stay out; the one blue cube, the real fix, drops into the slot.");
}

/** 04: the fix rerun again and again, every run passing. */
function stepProve() {
  const out = [];
  const all = [];
  for (let k = 0; k < 3; k++) {
    const b = [0, 0, k * 16, 104, 104, 6];
    all.push(...Object.values(boxFaces(...b)).flat());
    out.push(box(b, { top: k === 2 ? ACCENT_TOP : WHITE, left: SOFT, right: SHADE, stroke: INK, width: 1.1 }));
  }
  const cx = 52;
  const cy = 52;
  const z = 20;
  const R = 104;
  const ring = [];
  for (let a = 0; a <= 360; a += 6) {
    const t = (a * Math.PI) / 180;
    ring.push(P(cx + R * Math.cos(t), cy + R * Math.sin(t), z).join(","));
    all.push([cx + R * Math.cos(t), cy + R * Math.sin(t), z]);
  }
  const orbit = `<polyline points="${ring.join(" ")}" ${line1} stroke-dasharray="2 4"/>`;
  const runs = [];
  for (let i = 0; i < 20; i++) {
    const t = (i / 20) * Math.PI * 2;
    const [px, py] = P(cx + R * Math.cos(t), cy + R * Math.sin(t), z);
    runs.push(`<circle cx="${px}" cy="${py}" r="3.6" fill="${GREEN}"/>`);
  }
  // Runs behind the stack are drawn first, so the stack hides them.
  const behind = runs.filter((_, i) => Math.sin((i / 20) * Math.PI * 2) + Math.cos((i / 20) * Math.PI * 2) < 0);
  const front = runs.filter((_, i) => Math.sin((i / 20) * Math.PI * 2) + Math.cos((i / 20) * Math.PI * 2) >= 0);
  return svg(viewBox(all, 10), orbit + behind.join("") + out.join("") + front.join(""), "Three plates stacked, ringed by an orbit of 20 green dots: the fix rerun 20 times, every run passing.");
}

const files = { "img/step-1.svg": stepReruns(), "img/step-2.svg": stepTrace(), "img/step-3.svg": stepGate(), "img/step-4.svg": stepProve() };
for (const [name, body] of Object.entries(files)) writeFileSync(fileURLToPath(new URL(name, root)), body);

const indexPath = fileURLToPath(new URL("index.html", root));
const html = readFileSync(indexPath, "utf8");
const START = "<!-- hero-art:start -->";
const END = "<!-- hero-art:end -->";
const a = html.indexOf(START);
const b = html.indexOf(END);
if (a === -1 || b < a) throw new Error("index.html has no hero-art markers");
writeFileSync(indexPath, `${html.slice(0, a + START.length)}\n${hero()}\n${html.slice(b)}`);
console.log(`wrote ${Object.keys(files).join(", ")} and the hero art`);
