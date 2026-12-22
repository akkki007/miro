// Draws the blue-hour hills used by the web app: a misty skyline far back, then
// four rolling ridges that darken towards the front, each with faint contour rows.
// Run: node src/ui/hills.mjs   (writes src/ui/public/img/hills.svg)
import { writeFileSync } from "node:fs";

const W = 1600;
const H = 420;
const STEP = 16;

/** A ridge as the sum of a few sine waves, so every edge is smooth and the file is deterministic. */
const ridge = (base, waves) => (x) => base + waves.reduce((y, [a, f, p]) => y + a * Math.sin((2 * Math.PI * f * x) / W + p), 0);

function area(fy) {
  let d = `M0 ${H} L0 ${fy(0).toFixed(1)}`;
  for (let x = STEP; x <= W; x += STEP) d += ` L${x} ${fy(x).toFixed(1)}`;
  return `${d} L${W} ${H} Z`;
}

function line(fy) {
  let d = `M0 ${fy(0).toFixed(1)}`;
  for (let x = STEP; x <= W; x += STEP) d += ` L${x} ${fy(x).toFixed(1)}`;
  return d;
}

/** Contour rows under a ridge: the same curve, lower and a little flatter each time. */
function rows(fy, count, gap) {
  const out = [];
  for (let k = 1; k <= count; k++) {
    const flat = 1 - k * 0.07;
    out.push(line((x) => fy(x) * flat + (1 - flat) * H * 0.92 + k * gap));
  }
  return out;
}

// A far skyline in the mist: deterministic blocks of varying height.
function skyline() {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let d = "";
  let x = -10;
  while (x < W + 10) {
    const w = 14 + rnd() * 34;
    const h = 14 + rnd() * 36 + (rnd() < 0.1 ? 34 : 0);
    const top = 262 - h;
    d += `M${x.toFixed(1)} 300 V${top.toFixed(1)} H${(x + w).toFixed(1)} V300 Z `;
    x += w + 2 + rnd() * 9;
  }
  return d.trim();
}

const layers = [
  { fy: ridge(262, [[24, 0.85, 0.4], [12, 2.1, 1.9], [4, 4.7, 0.2]]), top: "#c3cee9", bottom: "#aebee2", rows: 3, gap: 15, o: 0.22 },
  { fy: ridge(300, [[30, 0.7, 2.4], [13, 1.8, 0.7], [4, 4.1, 2.9]]), top: "#8ea3d4", bottom: "#7189c4", rows: 4, gap: 14, o: 0.16 },
  { fy: ridge(342, [[26, 0.95, 4.3], [12, 1.7, 1.3], [4, 4.9, 0.6]]), top: "#4d6cae", bottom: "#3a5698", rows: 4, gap: 13, o: 0.13 },
  { fy: ridge(386, [[20, 0.6, 1.2], [9, 1.9, 3.3], [3, 5.6, 1.7]]), top: "#1f376d", bottom: "#0f1f45", rows: 3, gap: 11, o: 0.1 },
];

const defs = layers
  .map((l, i) => `<linearGradient id="h${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${l.top}"/><stop offset="1" stop-color="${l.bottom}"/></linearGradient><clipPath id="c${i}"><path d="${area(l.fy)}"/></clipPath>`)
  .join("");

const body = layers
  .map(
    (l, i) =>
      `<path d="${area(l.fy)}" fill="url(#h${i})"/><g clip-path="url(#c${i})" fill="none" stroke="#fff" stroke-opacity="${l.o}" stroke-width="1.2">${rows(l.fy, l.rows, l.gap)
        .map((d) => `<path d="${d}"/>`)
        .join("")}</g><path d="${line(l.fy)}" fill="none" stroke="#fff" stroke-opacity="${(l.o * 1.6).toFixed(2)}" stroke-width="1.4"/>`,
  )
  .join("");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMax slice">
<defs><linearGradient id="mist" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f6fb" stop-opacity="0"/><stop offset="1" stop-color="#dfe6f4"/></linearGradient>
<linearGradient id="town" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c3cde6" stop-opacity="0.85"/><stop offset="1" stop-color="#dfe6f4" stop-opacity="0"/></linearGradient>
<filter id="blur" x="-5%" y="-20%" width="110%" height="140%"><feGaussianBlur stdDeviation="1.6"/></filter>${defs}</defs>
<rect y="120" width="${W}" height="${H - 120}" fill="url(#mist)"/>
<path d="${skyline()}" fill="url(#town)" opacity="0.7" filter="url(#blur)"/>
${body}
</svg>
`;

writeFileSync("src/ui/public/img/hills.svg", svg);
console.log(`hills.svg written (${svg.length} bytes)`);
