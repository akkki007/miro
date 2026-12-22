/**
 * The look shared by the HTML reports: a light "morning" theme, the page shell and small building
 * blocks. Every value that comes from a run (test names, model text, diffs) must pass through `esc`.
 */

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const pct = (r: number): string => `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`;

/** Dollars, with four decimals for the tiny amounts a cheap model costs. */
export const usd = (n: number): string => `$${n.toFixed(n > 0 && n < 0.1 ? 4 : 2)}`;

export function duration(a: string, b: string): string {
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** "HH:MM UTC" in a <time> element; the page's script rewrites it to the reader's own clock. */
export const clockTag = (iso: string): string => `<time datetime="${esc(iso)}" data-clock>${esc(iso.slice(11, 16))} UTC</time>`;

/** "Monday 21 December", in UTC (the script shows the reader's local date). */
export function dayTag(iso: string): string {
  const day = new Date(iso);
  const text = Number.isNaN(day.getTime())
    ? ""
    : day.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return `<time datetime="${esc(iso)}" data-day>${esc(text)}</time>`;
}

/** The last folder of a repo path ("C:\work\shop" → "shop"), for headlines; the full path goes in a title. */
export function repoName(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? dir;
}

/** A repo's short name in bold, with its full path on hover. */
export const repoTag = (dir: string): string => `<b title="${esc(dir)}">${esc(repoName(dir))}</b>`;

/** "test/a.test.ts::adds items" → file and test name. */
export function splitTestId(id: string): { file: string; name: string } {
  const at = id.indexOf("::");
  return at === -1 ? { file: "", name: id } : { file: id.slice(0, at), name: id.slice(at + 2) };
}

/** "test-order-leak" → "Test order leak". */
export function humanize(slug: string): string {
  const text = slug.replace(/[-_]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A test's name in bold with its file underneath. */
export function testLabel(id: string): string {
  const { file, name } = splitTestId(id);
  return `<div class="tname">${esc(name)}</div>${file ? `<div class="tfile">${esc(file)}</div>` : ""}`;
}

export interface RunCounts {
  pass: number;
  fail: number;
  /** Planned runs that never happened (verification stops at the first failure). */
  skip?: number;
}

const clampCount = (n: number | undefined, room: number) => Math.max(0, Math.min(Math.round(n ?? 0), room));

/**
 * One dot per run: a count you can see. `failFirst` groups failures at the start, for counts with
 * no order; otherwise dots follow the runs as they happened. Runs that never happened are hollow.
 * Large counts get smaller dots so 200 reruns still fit in a few rows.
 */
export function dots(runs: RunCounts, label: string, failFirst = false): string {
  let room = 400;
  const fail = clampCount(runs.fail, room);
  room -= fail;
  const pass = clampCount(runs.pass, room);
  room -= pass;
  const skip = clampCount(runs.skip, room);
  const f = '<i class="f"></i>'.repeat(fail);
  const p = "<i></i>".repeat(pass);
  return `<span class="dots${fail + pass + skip > 60 ? " sm" : ""}" role="img" aria-label="${esc(label)}">${failFirst ? f + p : p + f}${'<i class="s"></i>'.repeat(skip)}</span>`;
}

export interface Figure {
  /** Small label above the number. */
  k: string;
  v: string;
  /** One line under the number. */
  c?: string;
  tone?: "pass" | "fail" | "warn";
}

export const figures = (items: Figure[]): string =>
  `<div class="figs">${items
    .map((f) => `<div class="fig"><div class="k">${f.tone ? `<i class="${f.tone}"></i>` : ""}${esc(f.k)}</div><div class="v">${esc(f.v)}</div>${f.c ? `<div class="c">${esc(f.c)}</div>` : ""}</div>`)
    .join("")}</div>`;

export interface SectionParts {
  id?: string;
  label: string;
  /** HTML: escape run values before passing them in. */
  title: string;
  intro?: string;
  body: string;
}

/** Numbers and renders sections in order. */
export const sections = (parts: SectionParts[]): string =>
  parts
    .map(
      (s, i) =>
        `<section class="sec"${s.id ? ` id="${esc(s.id)}"` : ""}><div class="sh"><p class="eyebrow"><span>${String(i + 1).padStart(2, "0")}</span>${esc(s.label)}</p><h2>${s.title}</h2>${s.intro ? `<p class="intro">${s.intro}</p>` : ""}</div>${s.body}</section>`,
    )
    .join("\n");

/** The miro mascot (a white face peeking in from the corner), as a small inline SVG. */
export function mascot(id: string): string {
  return `<svg class="mascot" viewBox="0 0 32 32" aria-hidden="true"><defs><clipPath id="${id}c"><rect width="32" height="32" rx="9"/></clipPath><radialGradient id="${id}g" cx="38%" cy="34%" r="75%"><stop offset="0" stop-color="#fff"/><stop offset=".7" stop-color="#f1f3f6"/><stop offset="1" stop-color="#d9dee5"/></radialGradient></defs><g clip-path="url(#${id}c)"><rect width="32" height="32" fill="#8cc8f0"/><circle cx="13" cy="22" r="18.5" fill="url(#${id}g)"/><rect x="8.6" y="13.2" width="4" height="7.4" rx="2" transform="rotate(-16 10.6 16.9)" fill="#121214"/><rect x="17.4" y="10.6" width="3.8" height="7" rx="1.9" transform="rotate(-16 19.3 14.1)" fill="#121214"/></g></svg>`;
}

export const REPORT_FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter+Tight:wght@300;400;500&family=Inter:opsz,wght@14..32,400..600&display=swap">`;

export const REPORT_CSS = `
:root{--paper:#faf9f6;--card:#fff;--ink:#16161a;--ink-2:#4a4a54;--ink-3:#72727c;--ink-4:#a9a8b0;--line:#e8e5de;--line-2:#f1efea;--blue:#3354ff;--pass:#1d7f52;--pass-bg:#e5f4eb;--pass-dot:#35b27d;--fail:#bd3a2f;--fail-bg:#fcebe7;--fail-dot:#ec5b4f;--warn:#93590b;--warn-bg:#fcf0d6;--display:"Inter Tight","Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--text:"Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:400 14.5px/1.6 var(--text);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}
b{font-weight:500}
.dawn{position:absolute;left:0;right:0;top:0;height:780px;z-index:-1;pointer-events:none;background:radial-gradient(560px 380px at 80% 250px,rgb(255 205 165/.55),rgb(255 205 165/0) 70%),radial-gradient(1100px 440px at 25% -140px,rgb(186 198 255/.6),rgb(186 198 255/0) 72%),linear-gradient(180deg,#eceefa 0,#f6f0ea 380px,var(--paper) 720px)}
.wrap{position:relative;z-index:0;max-width:1104px;margin:0 auto;padding:0 48px}
.mast{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;height:68px;border-bottom:1px solid rgb(22 22 26/.08)}
.brand{display:flex;align-items:center;gap:10px;font:500 20px/1 var(--display);letter-spacing:-.025em}
.mascot{width:26px;height:26px;flex:none;border-radius:8px;box-shadow:0 0 0 1px rgb(22 22 26/.07)}
.mast .mid{font:500 10.5px/1 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--ink-3)}
.mast .run{justify-self:end}
.chip{display:inline-flex;align-items:center;height:26px;padding:0 10px;border-radius:7px;background:rgb(255 255 255/.72);box-shadow:0 0 0 1px rgb(22 22 26/.08);font:500 11px/1 var(--mono);color:var(--ink-2)}
.hero{position:relative;padding:92px 0 0}
.sun{position:absolute;right:0;top:6px;width:350px;height:226px;overflow:hidden;pointer-events:none;border-bottom:1px solid rgb(22 22 26/.16);-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 24%,#000 76%,transparent 100%);mask-image:linear-gradient(90deg,transparent 0,#000 24%,#000 76%,transparent 100%)}
.sun::before{content:"";position:absolute;left:50%;top:78px;width:300px;height:300px;margin-left:-150px;border-radius:50%;background:radial-gradient(circle at 50% 30%,#fff3e6 0,#ffdcbc 46%,#ffc497 100%);box-shadow:0 0 110px 36px rgb(255 196 150/.38)}
.kicker{position:relative;display:flex;flex-wrap:wrap;gap:8px 12px;margin:0;font:500 11px/1.2 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3)}
.kicker b{color:var(--ink);font-weight:500}.kicker i{font-style:normal;color:var(--ink-4)}
h1{position:relative;margin:26px 0 0;max-width:720px;font:300 70px/1.02 var(--display);letter-spacing:-.047em}
h1 .then{display:block;text-wrap:balance;padding-bottom:.08em;background:linear-gradient(96deg,#2c48ff 0%,#6577ff 55%,#a99bff 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{position:relative;max-width:660px;margin:28px 0 0;font-size:17px;line-height:1.62;color:var(--ink-2)}
.lede b{color:var(--ink)}
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin-top:64px;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.fig{padding:22px 26px 26px;border-left:1px solid var(--line)}
.fig:first-child{border-left:0;padding-left:0}
.fig .k,.eyebrow{font:500 10.5px/1.2 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3)}
.fig .k{display:flex;align-items:center;gap:8px}
.fig .k i{width:7px;height:7px;border-radius:50%;background:var(--ink-4)}
.fig .k i.pass{background:var(--pass-dot)}.fig .k i.fail{background:var(--fail-dot)}.fig .k i.warn{background:#f2a33a}
.fig .v{margin-top:16px;font:300 46px/1 var(--display);letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.fig .c{margin-top:10px;font-size:12.5px;line-height:1.45;color:var(--ink-3)}
.note{margin:14px 0 0;max-width:760px;font-size:12px;line-height:1.55;color:var(--ink-3)}
.note b{color:var(--ink-2)}
.sec{padding-top:96px}
.sh{margin-bottom:28px}
.eyebrow{display:flex;gap:12px;margin:0 0 14px}
.eyebrow span{color:var(--ink-4)}
h2{margin:0;max-width:840px;font:300 36px/1.14 var(--display);letter-spacing:-.032em}
h2 .soft{color:var(--ink-3)}
.intro{max-width:660px;margin:14px 0 0;color:var(--ink-2)}
.card{position:relative;background:var(--card);border-radius:18px;box-shadow:0 0 0 1px rgb(22 22 26/.06),0 1px 2px rgb(22 22 26/.04),0 14px 34px -20px rgb(22 22 26/.2)}
.card+.card{margin-top:16px}
.pad{padding:26px 28px}
.grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.grid2 .card+.card{margin-top:0}
.tag{display:inline-flex;align-items:center;gap:6px;height:23px;padding:0 9px;border-radius:999px;background:#f0eee9;color:var(--ink-2);font:500 11px/1 var(--text);white-space:nowrap}
.tag.pass{background:var(--pass-bg);color:var(--pass)}.tag.fail{background:var(--fail-bg);color:var(--fail)}.tag.warn{background:var(--warn-bg);color:var(--warn)}
.tag.mono{font:500 10.5px/1 var(--mono)}
.tname{font-weight:500;overflow-wrap:anywhere}
.tfile{margin-top:3px;font:400 11.5px/1.4 var(--mono);color:var(--ink-3);overflow-wrap:anywhere}
.empty{color:var(--ink-3)}
.ok{display:flex;gap:12px;align-items:center}
.ok::before{content:"";flex:none;width:9px;height:9px;border-radius:50%;background:var(--pass-dot);box-shadow:0 0 0 4px var(--pass-bg)}
.issues{margin:0;padding:6px 0;list-style:none}
.issues li{display:grid;grid-template-columns:112px minmax(0,1fr);gap:16px;align-items:baseline;padding:13px 28px}
.issues li+li{border-top:1px solid var(--line-2)}
.safe{display:flex;gap:12px;align-items:flex-start;margin-top:16px;padding:14px 18px;border-radius:12px;background:var(--pass-bg);color:#155c3c;font-size:13px}
.safe::before{content:"";flex:none;width:8px;height:8px;margin-top:6px;border-radius:50%;background:var(--pass-dot)}
.queue .row{display:grid;grid-template-columns:34px minmax(0,1fr) minmax(0,1.05fr);gap:18px;align-items:center;padding:16px 24px}
.queue .row+.row{border-top:1px solid var(--line-2)}
.idx{font:500 11px/1 var(--mono);color:var(--ink-4)}
.cmd{display:flex;align-items:center;gap:8px;min-width:0}
.cmd code{flex:1;min-width:0;overflow-x:auto;scrollbar-width:none;white-space:nowrap;padding:9px 12px;border-radius:9px;background:#16171d;color:#e4e8ff;font:400 11.5px/1.3 var(--mono);-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 30px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 30px),transparent)}
.copy{flex:none;height:33px;padding:0 13px;border:0;border-radius:9px;background:#fff;box-shadow:0 0 0 1px rgb(22 22 26/.1),0 1px 2px rgb(22 22 26/.05);font:500 12px/1 var(--text);color:var(--ink);cursor:pointer}
.copy:hover{box-shadow:0 0 0 1px rgb(22 22 26/.2),0 2px 4px rgb(22 22 26/.08)}
.fix{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.12fr)}
.fix .main{padding:28px 30px 30px}
.fix .side{min-width:0;border-left:1px solid var(--line-2);border-radius:0 18px 18px 0;background:#fcfbf9}
.top{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.fix h3,.still h3{margin:14px 0 0;font:400 23px/1.22 var(--display);letter-spacing:-.022em;overflow-wrap:anywhere}
.fix .tfile,.still .tfile{margin-top:6px}
.cause{margin:16px 0 0;color:var(--ink-2)}
.cause b{color:var(--ink)}
.also{margin:12px 0 0;font-size:13px;color:var(--ink-2)}
.proof{display:grid;gap:14px;margin-top:22px;padding-top:20px;border-top:1px solid var(--line-2)}
.pr{display:grid;grid-template-columns:62px minmax(0,1fr);gap:12px}
.pk{font:500 10.5px/18px var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3)}
.pc{margin-top:7px;font-size:12.5px;color:var(--ink-3)}.pc b{color:var(--ink)}
.dots{display:flex;flex-wrap:wrap;gap:4px;padding-top:4px}
.dots i{width:10px;height:10px;border-radius:50%;background:var(--pass-dot)}
.dots i.f{background:var(--fail-dot)}.dots i.s{background:transparent;box-shadow:inset 0 0 0 1.5px var(--line)}
.dots.sm{gap:3px}.dots.sm i{width:6px;height:6px}
.checks{display:flex;flex-wrap:wrap;gap:6px;margin-top:20px}
.quote{margin:18px 0 0;padding-left:14px;border-left:2px solid var(--line);font-size:13.5px;color:var(--ink-2)}
.quote cite{display:block;margin-top:8px;font:500 10px/1 var(--mono);font-style:normal;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3)}
.fix .cmd{margin-top:22px}
.dfile{display:flex;justify-content:space-between;gap:12px;padding:18px 22px 10px;font:500 11.5px/1.4 var(--mono);color:var(--ink-2)}
.dfile span{overflow-wrap:anywhere}.dfile .n{flex:none;color:var(--ink-3)}.dfile .a{color:var(--pass)}.dfile .d{color:var(--fail)}
.code{overflow-x:auto;padding-bottom:16px;font:400 12px/1.75 var(--mono);tab-size:2}
.lines{display:grid;min-width:100%;width:max-content}
.ln{display:grid;grid-template-columns:46px 18px 1fr;padding-right:22px;white-space:pre;color:var(--ink-2)}
.ln .no{padding-right:12px;text-align:right;color:var(--ink-4);-webkit-user-select:none;user-select:none}
.ln .sg{color:var(--ink-4);-webkit-user-select:none;user-select:none}
.ln.add{background:#e6f5ec;color:#145538}.ln.add .sg,.ln.add .no{color:#2d9465}
.ln.del{background:#fbe9e6;color:#86281f}.ln.del .sg,.ln.del .no{color:#d0574b}
.ln.hunk{color:var(--ink-4)}
.more{padding:6px 22px 0;font-size:12px;color:var(--ink-3)}
.still{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:0}
.still .main{padding:28px 30px}
.still .side{padding:28px 30px;border-left:1px solid var(--line-2)}
.why{margin:16px 0 0;font-size:13.5px;color:var(--ink-2)}.why b{color:var(--ink)}
.steps{margin:0;padding:0;list-style:none}
.steps li{position:relative;display:grid;grid-template-columns:28px minmax(0,1fr);gap:14px;padding-bottom:20px}
.steps li:last-child{padding-bottom:0}
.steps li::before{content:"";position:absolute;left:13.5px;top:32px;bottom:4px;width:1px;background:var(--line)}
.steps li:last-child::before{display:none}
.steps .n{display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:#f0eee9;font:500 11px/1 var(--mono);color:var(--ink-2)}
.steps .fail .n{background:var(--fail-bg);color:var(--fail)}.steps .pass .n{background:var(--pass-bg);color:var(--pass)}.steps .warn .n{background:var(--warn-bg);color:var(--warn)}
.steps b{display:block;padding-top:4px;font-weight:500}
.steps p{margin:4px 0 0;font-size:13px;color:var(--ink-2)}
.steps .dots{margin-top:8px}
.cheat .pad{padding-bottom:22px}
.cheat .rules{display:flex;flex-wrap:wrap;gap:6px}
.cheat h3{margin:14px 0 0;font:400 19px/1.25 var(--display);letter-spacing:-.018em;overflow-wrap:anywhere}
.cheat .said{margin:10px 0 0;font-size:13px;color:var(--ink-2)}
.cheat .then{margin:14px 0 0;font-size:12.5px;color:var(--ink-3)}.cheat .then b{color:var(--ink)}
.cheat .code{border-top:1px solid var(--line-2);padding-top:10px;background:#fcfbf9;border-radius:0 0 18px 18px}
.tl{padding:22px 28px 24px}
.tl .head,.tl .row{display:grid;grid-template-columns:210px minmax(0,1fr)}
.tl .axis{position:relative;height:26px;border-bottom:1px solid var(--line)}
.tl .tick{position:absolute;bottom:7px;transform:translateX(-50%);font:400 10.5px/1 var(--mono);color:var(--ink-3);white-space:nowrap}
.tl .tick::after{content:"";position:absolute;left:50%;top:15px;height:5px;width:1px;background:var(--line)}
.tl .body{position:relative}
.tl .row{height:32px;align-items:center}
.tl .row+.row{border-top:1px dashed var(--line-2)}
.tl .lbl{padding-right:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;color:var(--ink-2)}
.tl .lbl b{font-weight:500;color:var(--ink)}
.tl .track{position:relative;height:100%}
.tl .seg{position:absolute;top:12px;height:8px;min-width:3px;border-radius:4px}
.tl .end{position:absolute;top:9px;width:14px;height:14px;margin-left:-7px;border:2.5px solid #fff;border-radius:50%;box-shadow:0 0 0 1px rgb(22 22 26/.14);background:var(--ink-4)}
.tl .end.pass{background:var(--pass-dot)}.tl .end.fail{background:var(--fail-dot)}
.tl .over{position:absolute;top:0;bottom:0;left:210px;right:0;pointer-events:none}
.tl .gap{position:absolute;top:0;bottom:0;background:repeating-linear-gradient(135deg,rgb(22 22 26/.045) 0 5px,transparent 5px 10px);border-left:1px solid var(--line);border-right:1px solid var(--line)}
.tl .gap span{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:4px 6px;border-radius:7px;background:var(--card);box-shadow:0 0 0 1px var(--line);font:500 9.5px/1.3 var(--mono);letter-spacing:.03em;color:var(--ink-3);white-space:nowrap;text-align:center}
.tl .resume{position:absolute;top:-2px;bottom:0;border-left:1.5px dashed var(--fail-dot);opacity:.75}
.legend{display:flex;flex-wrap:wrap;gap:8px 18px;margin-top:18px;padding-top:16px;border-top:1px solid var(--line-2);font-size:12px;color:var(--ink-3)}
.legend span{display:inline-flex;align-items:center;gap:7px}
.legend i{width:10px;height:10px;border-radius:3px}
.legend i.rs{width:0;height:12px;border-radius:0;border-left:1.5px dashed var(--fail-dot)}
.r-runner{background:#9aa3b5}.r-triage{background:#b9a9f6}.r-detective{background:#7a69ee}.r-fixer{background:#3354ff}.r-gatekeeper{background:#f2a33a}.r-verifier{background:#35b27d}.r-reporter{background:#16161a}
.relay{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:16px}
.relay .k{margin-right:6px;font:500 10.5px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3)}
.relay i{font-style:normal;color:var(--ink-4)}
details{margin-top:16px}
summary{cursor:pointer;font-size:13px;font-weight:500;color:var(--ink-2)}
.lanes{margin-top:12px}
.lane{display:grid;grid-template-columns:minmax(0,260px) minmax(0,1fr);gap:16px;padding:10px 0;border-top:1px solid var(--line-2);font-size:12.5px}
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:4px}.flow i{font-style:normal;font-size:11px;color:var(--ink-4)}
.tscroll{overflow-x:auto}.tscroll table{min-width:680px}.tscroll th,.tscroll td{white-space:nowrap;overflow-wrap:normal}
table{width:100%;border-collapse:collapse;font-size:13px}
td.num{font-variant-numeric:tabular-nums}
.tests li{grid-template-columns:112px minmax(0,1fr) auto}
.since{font:400 11.5px/1.4 var(--mono);color:var(--ink-3);white-space:nowrap}
th{padding:0 14px 10px 0;text-align:left;font:500 10.5px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-3)}
td{padding:11px 14px 11px 0;border-top:1px solid var(--line-2);vertical-align:top;overflow-wrap:anywhere}
.foot{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:24px;align-items:end;margin-top:120px;padding:44px 0 64px;border-top:1px solid var(--line)}
.foot .bye{display:flex;align-items:center;gap:14px;font:300 30px/1.1 var(--display);letter-spacing:-.03em}
.foot .bye .mascot{width:34px;height:34px;border-radius:10px}
.foot .meta{font:400 11.5px/1.7 var(--mono);color:var(--ink-3);text-align:right}
.foot code{font:inherit;color:var(--ink-2)}
@media (max-width:860px){.wrap{padding:0 20px}.mast{grid-template-columns:1fr auto}.mast .mid{display:none}.hero{padding-top:56px}h1{font-size:46px}.sun{width:230px;height:150px;top:18px;opacity:.75;border-bottom:0}.sun::before{top:46px;width:200px;height:200px;margin-left:-100px}h2{font-size:29px}.sec{padding-top:72px}.figs{grid-template-columns:1fr 1fr}.fig{padding:18px 14px 20px 0;border-left:0;border-top:1px solid var(--line)}.fig:nth-child(-n+2){border-top:0}.fig:nth-child(2n){padding-left:16px;border-left:1px solid var(--line)}.fig .v{font-size:36px}.dots i{width:8px;height:8px}.dots{gap:3px}.fix,.still,.grid2{grid-template-columns:minmax(0,1fr)}.fix .side,.still .side{border-left:0;border-top:1px solid var(--line-2);border-radius:0 0 18px 18px}.queue .row{grid-template-columns:minmax(0,1fr)}.idx{display:none}.issues li{grid-template-columns:minmax(0,1fr);gap:6px;padding:13px 20px}.pad,.fix .main,.still .main,.still .side{padding:22px 20px}.tl{padding:18px 16px;overflow-x:auto}.tl .head,.tl .body{min-width:640px}.tl .head,.tl .row{grid-template-columns:130px minmax(0,1fr)}.tl .over{left:130px}.lane{grid-template-columns:minmax(0,1fr)}.foot{grid-template-columns:minmax(0,1fr)}.foot .meta{text-align:left}}
@media print{body{background:#fff}.dawn,.sun,.copy{display:none}.card{box-shadow:0 0 0 1px #ddd;break-inside:avoid}.sec{padding-top:48px}}
`;

/** Copy buttons, and times and dates shown in the reader's own time zone. */
export const REPORT_SCRIPT = `<script>
(function(){
  var zone=Intl.DateTimeFormat().resolvedOptions().timeZone||"";
  document.querySelectorAll("time[data-clock]").forEach(function(t){var d=new Date(t.getAttribute("datetime"));if(!isNaN(d))t.textContent=d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",hour12:false});});
  document.querySelectorAll("time[data-day]").forEach(function(t){var d=new Date(t.getAttribute("datetime"));if(!isNaN(d))t.textContent=d.toLocaleDateString([],{weekday:"long",day:"numeric",month:"long"});});
  document.querySelectorAll("[data-zone]").forEach(function(e){if(zone)e.textContent="Times in your time zone ("+zone+")";});
  document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b||!navigator.clipboard)return;navigator.clipboard.writeText(b.getAttribute("data-copy")).then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500);});});
})();
</script>`;

export interface ReportPage {
  title: string;
  /** Shown in the middle of the masthead, e.g. "Morning report". */
  label: string;
  /** Run or shift id, shown top right. */
  chip: string;
  /** The morning the report is for (when the run finished). */
  dateIso: string;
  /** HTML after the date in the kicker line. */
  kicker: string;
  /** Plain text: the line under "Good morning." */
  lineTwo: string;
  /** HTML paragraph under the headline. */
  lede: string;
  /** HTML: figures and notes under the lede. */
  summary: string;
  /** HTML: the numbered sections. */
  body: string;
  /** HTML: the right side of the footer. */
  footer: string;
}

/** The whole page: masthead, morning headline, sections and footer. */
export function reportPage(p: ReportPage): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="color-scheme" content="light">
${REPORT_FONTS}
<style>${REPORT_CSS}</style></head>
<body><div class="dawn" aria-hidden="true"></div><div class="wrap">
<header class="mast"><span class="brand">${mascot("m1")}miro</span><span class="mid">${esc(p.label)}</span><span class="run"><span class="chip">${esc(p.chip)}</span></span></header>
<main>
<section class="hero"><div class="sun" aria-hidden="true"></div>
<p class="kicker">${dayTag(p.dateIso)}<i>/</i>${p.kicker}</p>
<h1>Good morning. <span class="then">${esc(p.lineTwo)}</span></h1>
<p class="lede">${p.lede}</p>
${p.summary}
</section>
${p.body}
</main>
<footer class="foot"><div class="bye">${mascot("m2")}Have a good day.</div><div class="meta">${p.footer}<br><span data-zone>Times in UTC</span></div></footer>
</div>
${REPORT_SCRIPT}
</body></html>
`;
}
