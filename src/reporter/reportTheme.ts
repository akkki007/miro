/**
 * The look shared by the HTML reports: a morning paper. A masthead and dateline, a headline that
 * states the finding, ruled figures, and sections whose headings say their point. Every value that
 * comes from a run (test names, model text, diffs) must pass through `esc`.
 */
import type { Briefing } from "./briefingAudio.ts";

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

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

/** A count as a newspaper writes it at the start of a sentence: words up to nine, then digits. */
export const counted = (n: number): string => WORDS[n] ?? String(n);

/** "HH:MM UTC" in a <time> element; the page's script rewrites it to the reader's own clock. */
export const clockTag = (iso: string): string => `<time datetime="${esc(iso)}" data-clock>${esc(iso.slice(11, 16))} UTC</time>`;

/** "Monday 21 December", in UTC (the script shows the reader's local date). */
export function dayTag(iso: string): string {
  const day = new Date(iso);
  const text = Number.isNaN(day.getTime())
    ? ""
    : day.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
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

/** A test's name with its file underneath. */
export function testLabel(id: string): string {
  const { file, name } = splitTestId(id);
  return `<div class="tname">${esc(name)}</div>${file ? `<div class="tfile">${esc(file)}</div>` : ""}`;
}

const ICONS = {
  check: '<path d="M3.5 8.4 6.6 11.4 12.5 4.8"/>',
  alert: '<path d="M8 4.2v4.6"/><path d="M8 11.4v.2"/>',
  back: '<path d="M6.2 4 3 7.2l3.2 3.2"/><path d="M3.4 7.2h6.1a3.6 3.6 0 0 1 0 7.2H8"/>',
  stop: '<path d="M5.6 4.6v6.8"/><path d="M10.4 4.6v6.8"/>',
} as const;

/** A small line icon that goes beside a word, never instead of one. */
export const icon = (name: keyof typeof ICONS): string =>
  `<svg class="ic ic-${name}" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;

export interface RunCounts {
  pass: number;
  fail: number;
  /** Planned runs that never happened (verification stops at the first failure). */
  skip?: number;
}

const clampCount = (n: number | undefined, room: number) => Math.max(0, Math.min(Math.round(n ?? 0), room));

/**
 * One dot per run: a count you can see. A failed run is a red square, so it differs from a pass by
 * shape as well as colour. `failFirst` is for detection's counts, which have no order: failures
 * come first and passes are drawn hollow, because a pass then proved nothing. Otherwise dots follow
 * the runs as they happened, and runs that never happened are dashed rings.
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
  const kind = failFirst ? "dots before" : "dots after";
  return `<span class="${kind}${fail + pass + skip > 60 ? " sm" : ""}" role="img" aria-label="${esc(label)}">${failFirst ? f + p : p + f}${'<i class="s"></i>'.repeat(skip)}</span>`;
}

export interface Figure {
  /** What the number counts, under it. */
  k: string;
  v: string;
  /** One line under the label. */
  c?: string;
  tone?: "pass" | "fail" | "warn";
}

const TONE_ICON = { pass: "check", fail: "alert", warn: "back" } as const;

/** The ruled row of key figures. Whole numbers count up when the row comes into view. */
export const figures = (items: Figure[]): string =>
  `<div class="figs" data-reveal>${items
    .map(
      (f) =>
        `<div class="fig${f.tone ? ` ${f.tone}` : ""}"><div class="v"${/^\d+$/.test(f.v) ? ` data-count="${esc(f.v)}"` : ""}>${esc(f.v)}</div><div class="k">${f.tone ? icon(TONE_ICON[f.tone]) : ""}${esc(f.k)}</div>${f.c ? `<div class="c">${esc(f.c)}</div>` : ""}</div>`,
    )
    .join("")}</div>`;

export interface SectionParts {
  id?: string;
  /** A short name for the section, above its heading. */
  label: string;
  /** HTML, a sentence that states the section's point: escape run values before passing them in. */
  title: string;
  intro?: string;
  body: string;
}

/** Renders sections in order, each under a full-width rule. */
export const sections = (parts: SectionParts[]): string =>
  parts
    .map(
      (s) =>
        `<section class="sec"${s.id ? ` id="${esc(s.id)}"` : ""} data-reveal><header class="sh"><p class="label">${esc(s.label)}</p><h2>${s.title}</h2>${s.intro ? `<p class="intro">${s.intro}</p>` : ""}</header>${s.body}</section>`,
    )
    .join("\n");

/** The miro mascot (a white face peeking in from the corner), as a small inline SVG. */
export function mascot(id: string): string {
  return `<svg class="mascot" viewBox="0 0 32 32" aria-hidden="true"><defs><clipPath id="${id}c"><rect width="32" height="32" rx="9"/></clipPath><radialGradient id="${id}g" cx="38%" cy="34%" r="75%"><stop offset="0" stop-color="#fff"/><stop offset=".7" stop-color="#f1f3f6"/><stop offset="1" stop-color="#d9dee5"/></radialGradient></defs><g clip-path="url(#${id}c)"><rect width="32" height="32" fill="#8cc8f0"/><circle cx="13" cy="22" r="18.5" fill="url(#${id}g)"/><rect x="8.6" y="13.2" width="4" height="7.4" rx="2" transform="rotate(-16 10.6 16.9)" fill="#121214"/><rect x="17.4" y="10.6" width="3.8" height="7" rx="1.9" transform="rotate(-16 19.3 14.1)" fill="#121214"/></g></svg>`;
}

export const REPORT_FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,400&family=Schibsted+Grotesk:wght@400..700&display=swap">`;

export const REPORT_CSS = `
:root{--paper:#fff;--wash:#f4f6fb;--wash-2:#eaeef8;--ink:#0b1233;--ink-2:#454e70;--ink-3:#6f7896;--ink-4:#a4abc2;--line:#dfe3ee;--line-2:#eceff6;--cobalt:#1534d3;--cobalt-2:#e6eaff;--lamp:#fff1c9;--pass:#0b7448;--pass-dot:#1aa765;--pass-bg:#e3f4ea;--fail:#bf321f;--fail-dot:#ee5440;--fail-bg:#fdebe7;--warn:#875300;--warn-bg:#fcf0d4;--serif:"Newsreader",Georgia,"Times New Roman",serif;--sans:"Schibsted Grotesk",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--ease:cubic-bezier(.2,.7,.2,1)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:400 16px/1.6 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
a{color:var(--cobalt);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:3px}
a:hover{text-decoration-thickness:2px}
b{font-weight:600}
code{font:400 .86em/1.4 var(--mono)}
.page{max-width:1200px;margin:0 auto;padding:0 40px}
.ic{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}

/* Masthead */
.mast{padding-top:22px}
.mast-row{display:flex;justify-content:space-between;align-items:center;gap:16px;font-size:14px;color:var(--ink-2)}
.brand{display:inline-flex;align-items:center;gap:9px;font:600 18px/1 var(--sans);letter-spacing:-.02em;color:var(--ink)}
.mascot{width:26px;height:26px;flex:none;border-radius:8px;box-shadow:0 0 0 1px rgb(11 18 51/.08)}
.paper{margin:26px 0 0;text-align:center;font:500 clamp(46px,7vw,92px)/.95 var(--serif);letter-spacing:-.03em;font-optical-sizing:auto}
.rules{position:relative;height:6px;margin-top:26px;border-top:2px solid var(--ink);border-bottom:1px solid var(--ink);transform-origin:50% 50%}
.dateline{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 0;margin:0;padding:11px 0 12px;border-bottom:1px solid var(--line);font-size:14.5px;color:var(--ink-2)}
.dateline>*+*::before{content:"·";margin:0 12px;color:var(--ink-4)}
.dateline b{font-weight:600;color:var(--ink)}

/* Front page */
.front{padding-top:52px}
h1{margin:0;max-width:17em;font:400 clamp(40px,5.4vw,74px)/1.02 var(--serif);letter-spacing:-.028em;text-wrap:balance;font-optical-sizing:auto}
h1 .wd{display:inline-block}
.front-grid{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:56px;align-items:start;margin-top:36px}
.front-grid.solo{grid-template-columns:minmax(0,760px)}
.deck{margin:0;font-size:19px;line-height:1.6;color:var(--ink-2)}
.deck b{color:var(--ink)}
.wrong{margin-top:30px;padding-top:16px;border-top:1px solid var(--ink)}
.wrong h2{margin:0 0 10px;font:600 15px/1.3 var(--sans);letter-spacing:0}
.issues{margin:0;padding:0;list-style:none}
.issues li{display:grid;grid-template-columns:22px minmax(0,1fr);gap:8px;padding:9px 0;font-size:15px;line-height:1.55;color:var(--ink-2)}
.issues li+li{border-top:1px solid var(--line-2)}
.issues li .ic{margin-top:4px}
.issues .fail .ic{color:var(--fail)}.issues .warn .ic{color:var(--warn)}.issues .pass .ic{color:var(--pass)}
.issues b{color:var(--ink)}
.issues .reg{display:block;margin-top:4px;font-size:13.5px;color:var(--ink-3)}

/* The lead picture: every flaky test, before and after */
.picture{margin:0;padding:22px 24px 18px;border-radius:14px;background:var(--wash)}
.ba-head,.ba-row{display:grid;grid-template-columns:minmax(0,1fr) var(--dw) var(--dw) 92px;gap:0 18px;align-items:center}
.ba{--dw:126px}
.ba.sm{--dw:142px}
.ba-head{padding-bottom:10px;border-bottom:1px solid var(--line);font-size:13px;line-height:1.3;color:var(--ink-3)}
.ba-row{padding:11px 0;border-bottom:1px solid var(--line)}
.ba-row:last-child{border-bottom:0}
.ba-name{min-width:0}
.ba-name b{display:block;font-weight:600;font-size:14.5px;line-height:1.3;overflow-wrap:anywhere}
.ba-name span{display:block;margin-top:2px;font-size:12.5px;line-height:1.35;color:var(--ink-3)}
.ba-none{font-size:12.5px;line-height:1.35;color:var(--ink-3)}
.ba-state{display:flex;align-items:center;gap:5px;font:600 13px/1.2 var(--sans);transition:opacity .5s,transform .5s var(--ease)}
.ba-state.pass{color:var(--pass)}.ba-state.fail{color:var(--fail)}.ba-state.warn{color:var(--warn)}
.picture figcaption{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:14px;padding-top:12px;border-top:1px solid var(--line);font-size:13px;line-height:1.45;color:var(--ink-3)}
.key{display:flex;flex-wrap:wrap;gap:4px 14px}
.key span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.key i{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--pass-dot)}
.key i.f{border-radius:2px;background:var(--fail-dot)}
.key i.h{background:transparent;box-shadow:inset 0 0 0 1.5px var(--ink-4)}
.key i.s{background:transparent;box-shadow:none;border:1.5px dashed var(--ink-4)}
.replay{flex:none;height:32px;padding:0 13px;border:0;border-radius:8px;background:#fff;box-shadow:0 0 0 1px var(--line);font:500 13px/1 var(--sans);color:var(--ink);cursor:pointer}
.replay:hover{box-shadow:0 0 0 1px var(--ink-4)}

/* The shift strip: one block per cycle, where it ran */
.strip{padding:8px 0 0}
.sc-track{position:relative;height:46px;border-radius:8px;background:#fff;box-shadow:inset 0 0 0 1px var(--line)}
.sc{position:absolute;top:6px;bottom:6px;display:grid;place-items:center;border-radius:5px;background:var(--cobalt);color:#fff;font:600 12px/1 var(--sans);transform-origin:0 50%;transition:transform .6s var(--ease)}
.sc.failed{background:var(--fail-dot)}
.sc.skipped{background:repeating-linear-gradient(135deg,rgb(11 18 51/.14) 0 4px,transparent 4px 8px);box-shadow:inset 0 0 0 1px var(--line);color:var(--ink-3)}
.sc b{font-weight:600}
.sc-axis{display:flex;justify-content:space-between;margin-top:8px;font-size:12.5px;color:var(--ink-3)}
.sc-notes{margin-top:14px}
.key i.sc-k{width:12px;border-radius:2px;background:var(--cobalt)}.key i.sc-k.failed{background:var(--fail-dot)}.key i.sc-k.skipped{background:repeating-linear-gradient(135deg,rgb(11 18 51/.2) 0 2px,transparent 2px 4px);box-shadow:inset 0 0 0 1px var(--line)}
.js .strip:not(.in) .sc{transform:scaleX(0)}
.js .strip.in .sc:nth-child(2){transition-delay:.1s}.js .strip.in .sc:nth-child(3){transition-delay:.2s}.js .strip.in .sc:nth-child(4){transition-delay:.3s}.js .strip.in .sc:nth-child(5){transition-delay:.4s}.js .strip.in .sc:nth-child(n+6){transition-delay:.5s}

/* Dots: one per run */
.dots{display:grid;grid-template-columns:repeat(10,9px);gap:4px;align-content:start}
.dots i{width:9px;height:9px;border-radius:50%;background:var(--pass-dot)}
.dots i.f{border-radius:2px;background:var(--fail-dot)}
.dots.before i:not(.f){background:transparent;box-shadow:inset 0 0 0 1.5px var(--ink-4)}
.dots i.s{background:transparent;border:1.5px dashed var(--ink-4)}
.dots.sm{grid-template-columns:repeat(20,5px);gap:2px}
.dots.sm i{width:5px;height:5px}
.dots.sm i.f{border-radius:1px}

/* Figures */
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-top:52px;border-top:1px solid var(--ink);border-bottom:1px solid var(--line)}
.fig{padding:22px 22px 24px 0}
.fig+.fig{padding-left:22px;border-left:1px solid var(--line)}
.fig .v{font:500 50px/1 var(--sans);letter-spacing:-.035em}
.fig .k{display:flex;align-items:center;gap:6px;margin-top:12px;font-weight:600;font-size:15px;line-height:1.3}
.fig.pass .k{color:var(--pass)}.fig.fail .k{color:var(--fail)}.fig.warn .k{color:var(--warn)}
.fig .c{margin-top:5px;font-size:13.5px;line-height:1.45;color:var(--ink-3)}
.sec .figs{margin-top:0}
.note{margin:14px 0 0;max-width:820px;font-size:13.5px;line-height:1.55;color:var(--ink-3)}
.note b{color:var(--ink-2)}

/* Sections */
.sec{position:relative;margin-top:104px;padding-top:20px}
.sec::before{content:"";position:absolute;left:0;right:0;top:0;height:1px;background:var(--ink);transform-origin:0 50%;transition:transform 1.1s var(--ease)}
.sh{margin-bottom:34px}
.label{margin:0 0 12px;font:600 15px/1.3 var(--sans);color:var(--cobalt)}
h2{margin:0;max-width:24em;font:400 clamp(30px,3.3vw,42px)/1.12 var(--serif);letter-spacing:-.02em;text-wrap:balance;font-optical-sizing:auto}
h2 .soft{color:var(--ink-3)}
.intro{max-width:44em;margin:14px 0 0;font-size:17px;line-height:1.6;color:var(--ink-2)}
.empty{color:var(--ink-3)}
.tname{font-weight:600;overflow-wrap:anywhere}
.tfile{margin-top:2px;font:400 12.5px/1.45 var(--mono);color:var(--ink-3);overflow-wrap:anywhere}
.calm{display:flex;gap:10px;align-items:flex-start;margin:20px 0 0;font-size:15px;color:var(--ink-2)}
.calm .ic{margin-top:4px;color:var(--pass)}
.calm b{color:var(--ink)}

/* For you this morning: the review checklist */
.queue{margin:0;padding:0;list-style:none;border-top:1px solid var(--line)}
.queue li{display:grid;grid-template-columns:30px minmax(0,1.05fr) minmax(0,1fr);gap:8px 22px;align-items:center;padding:16px 0;border-bottom:1px solid var(--line);transition:opacity .3s}
.queue .what{font-size:14px;line-height:1.5;color:var(--ink-2)}
.queue .what b{color:var(--ink)}
.queue li.done .tname{text-decoration:line-through;text-decoration-color:var(--ink-4)}
.queue li.done{opacity:.62}
.tick{position:relative;width:22px;height:22px;margin:0;appearance:none;-webkit-appearance:none;border-radius:6px;box-shadow:inset 0 0 0 1.5px var(--ink-4);cursor:pointer;transition:background .2s,box-shadow .2s}
.tick:hover{box-shadow:inset 0 0 0 1.5px var(--ink-2)}
.tick:checked{background:var(--cobalt);box-shadow:none}
.tick::after{content:"";position:absolute;left:7.5px;top:3.5px;width:5px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg) scale(0);transition:transform .25s var(--ease)}
.tick:checked::after{transform:rotate(45deg) scale(1)}
.tick:focus-visible{outline:2px solid var(--cobalt);outline-offset:2px}
.progress{display:flex;align-items:center;gap:14px;margin-top:16px;font-size:14px;color:var(--ink-3)}
.progress .bar{position:relative;flex:0 1 220px;height:4px;border-radius:2px;background:var(--line-2);overflow:hidden}
.progress .bar i{position:absolute;inset:0;border-radius:2px;background:var(--cobalt);transform-origin:0 50%;transform:scaleX(var(--done,0));transition:transform .5s var(--ease)}
.cmd{display:flex;align-items:center;gap:8px;min-width:0;margin:0}
.cmd code{flex:1;min-width:0;overflow-x:auto;scrollbar-width:none;white-space:nowrap;padding:9px 12px;border-radius:8px;background:var(--wash);box-shadow:inset 0 0 0 1px var(--line);font:400 12.5px/1.3 var(--mono);color:var(--ink)}
.copy{flex:none;height:35px;padding:0 13px;border:0;border-radius:8px;background:var(--ink);font:500 13px/1 var(--sans);color:#fff;cursor:pointer;transition:background .2s}
.copy:hover{background:var(--cobalt)}
.queue .what{margin:0 0 8px}
.queue .needs{display:flex;align-items:center;gap:6px;margin:0;font-size:14px;color:var(--ink-2)}
.queue .needs .ic{color:var(--fail)}

/* The fixes */
.fix{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:48px;padding:40px 0;border-top:1px solid var(--line)}
.fix:first-of-type{border-top:0;padding-top:4px}
.kicker{display:flex;flex-wrap:wrap;align-items:center;gap:4px 0;margin:0;font-size:14px;color:var(--ink-3)}
.kicker>*+*::before{content:"·";margin:0 9px;color:var(--ink-4)}
.kicker .st{display:inline-flex;align-items:center;gap:5px;font-weight:600}
.kicker .st.pass{color:var(--pass)}.kicker .st.fail{color:var(--fail)}.kicker .st.warn{color:var(--warn)}
h3{margin:10px 0 0;font:500 28px/1.18 var(--serif);letter-spacing:-.015em;overflow-wrap:anywhere}
.fix .tfile,.still .tfile{margin-top:6px}
.cause{margin:16px 0 0;font-size:15.5px;line-height:1.62;color:var(--ink-2)}
.cause b{color:var(--ink)}
.proof{display:grid;gap:14px;margin-top:22px;padding:18px 0 4px;border-top:1px solid var(--line-2)}
.pr{display:grid;grid-template-columns:64px minmax(0,1fr);gap:12px}
.pk{font-weight:600;font-size:13.5px;line-height:18px;color:var(--ink-2)}
.pc{margin-top:8px;font-size:13.5px;line-height:1.45;color:var(--ink-3)}
.pc b{color:var(--ink)}
.checks{margin:20px 0 0;padding:0;list-style:none;font-size:14px;color:var(--ink-2)}
.checks li{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-top:1px dashed var(--line)}
.checks li:last-child{border-bottom:1px dashed var(--line)}
.checks .ic{margin-top:3px}
.checks .pass .ic{color:var(--pass)}.checks .fail .ic{color:var(--fail)}.checks .warn .ic{color:var(--warn)}
.checks b{color:var(--ink)}
.pull{position:relative;margin:24px 0 0;padding:0 0 0 22px;font:italic 400 19px/1.45 var(--serif);color:var(--ink)}
.pull::before{content:"\\201C";position:absolute;left:-4px;top:-12px;font:400 54px/1 var(--serif);color:var(--cobalt)}
.pull cite{display:block;margin-top:10px;font:500 13px/1.3 var(--sans);font-style:normal;color:var(--ink-3)}
.fix .cmd{margin-top:22px}
.side{min-width:0}

/* Diffs */
.diff{border-radius:12px;background:var(--wash);overflow:hidden}
.diff+.diff{margin-top:14px}
.dfile{display:flex;justify-content:space-between;gap:12px;padding:13px 18px;border-bottom:1px solid var(--line);font:500 12.5px/1.4 var(--mono);color:var(--ink-2)}
.dfile span{overflow-wrap:anywhere}.dfile .n{flex:none;color:var(--ink-3)}.dfile .a{color:var(--pass)}.dfile .d{color:var(--fail)}
.code{overflow-x:auto;padding:10px 0 14px;font:400 12.5px/1.75 var(--mono);tab-size:2}
.lines{display:grid;min-width:100%;width:max-content}
.ln{display:grid;grid-template-columns:48px 18px 1fr;padding-right:22px;white-space:pre;color:var(--ink-2);background-repeat:no-repeat;background-size:100% 100%;transition:background-size .7s var(--ease)}
.ln .no{padding-right:12px;text-align:right;color:var(--ink-4);-webkit-user-select:none;user-select:none}
.ln .sg{color:var(--ink-4);-webkit-user-select:none;user-select:none}
.ln.add{background-image:linear-gradient(#dff3e7,#dff3e7);color:#0f4f33}.ln.add .sg,.ln.add .no{color:#2a8a5c}
.ln.del{background-image:linear-gradient(#fbe6e2,#fbe6e2);color:#7d2216}.ln.del .sg,.ln.del .no{color:#c9503f}
.ln.hunk{color:var(--ink-4)}
.more{padding:6px 18px 0;font:400 12.5px/1.4 var(--sans);color:var(--ink-3)}

/* Needs you */
.still{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:48px;padding:6px 0 0}
.still+.still{margin-top:40px;padding-top:40px;border-top:1px solid var(--line)}
.why{margin:14px 0 0;font-size:15.5px;line-height:1.6;color:var(--ink-2)}
.why b{color:var(--ink)}
.side-h{margin:0 0 14px;font-weight:600;font-size:15px}
.steps{margin:0;padding:0;list-style:none}
.steps li{position:relative;display:grid;grid-template-columns:30px minmax(0,1fr);gap:14px;padding-bottom:22px}
.steps li:last-child{padding-bottom:0}
.steps li::before{content:"";position:absolute;left:14.5px;top:34px;bottom:4px;width:1px;background:var(--line)}
.steps li:last-child::before{display:none}
.steps .n{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:var(--wash-2);font:600 13px/1 var(--sans);color:var(--ink-2)}
.steps .fail .n{background:var(--fail-bg);color:var(--fail)}.steps .pass .n{background:var(--pass-bg);color:var(--pass)}.steps .warn .n{background:var(--warn-bg);color:var(--warn)}
.steps b{display:block;padding-top:5px;font-weight:600}
.steps p{margin:4px 0 0;font-size:14px;line-height:1.55;color:var(--ink-2)}
.steps .dots{margin-top:10px}

/* Turned back */
.cheats{display:grid;gap:20px}
.cheat{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:48px}
.cheat .said{margin:12px 0 0;font-size:15px;line-height:1.6;color:var(--ink-2)}
.cheat .then{margin:14px 0 0;font-size:14px;color:var(--ink-3)}
.cheat .then b{color:var(--ink)}

/* Every test */
.tg{display:grid;grid-template-columns:repeat(auto-fill,minmax(34px,1fr));gap:6px;max-width:640px}
.cell{aspect-ratio:1;border-radius:6px;background:var(--wash-2);box-shadow:inset 0 0 0 1px var(--line);transition:transform .2s}
.cell.fixed{background:var(--pass-dot);box-shadow:none}
.cell.needs{background:var(--fail-dot);box-shadow:none;border-radius:3px}
.cell.fixed::after,.cell.needs::after{content:"";display:block;width:100%;height:100%;background-repeat:no-repeat;background-position:center;background-size:60%}
.cell.fixed::after{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='white' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3.5 8.4 6.6 11.4 12.5 4.8'/%3E%3C/svg%3E")}
.cell.needs::after{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='white' stroke-width='2.4' stroke-linecap='round'%3E%3Cpath d='M8 4v5'/%3E%3Cpath d='M8 12v.2'/%3E%3C/svg%3E")}
.cell:hover{transform:scale(1.12)}
.tg-wrap{display:grid;grid-template-columns:minmax(0,640px) minmax(0,1fr);gap:48px;align-items:start}
.tg-key{margin:0;padding:0;list-style:none;font-size:14.5px;color:var(--ink-2)}
.tg-key li{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line-2)}
.tg-key i{width:16px;height:16px;flex:none;border-radius:4px;background:var(--wash-2);box-shadow:inset 0 0 0 1px var(--line)}
.tg-key i.fixed{background:var(--pass-dot);box-shadow:none}.tg-key i.needs{background:var(--fail-dot);box-shadow:none;border-radius:2px}
.tg-key b{margin-left:auto;font-variant-numeric:tabular-nums}

/* How the night went */
.night{margin:0}
.night-top{display:flex;align-items:baseline;gap:14px;margin-bottom:18px}
.elapsed{margin:0;font-size:14.5px;color:var(--ink-3)}
.elapsed b{margin-right:8px;font:500 34px/1 var(--sans);letter-spacing:-.02em;color:var(--ink);font-variant-numeric:tabular-nums}
.elapsed .cn{font-variant-numeric:normal}
.gantt{position:relative}
.g-row{display:grid;grid-template-columns:120px minmax(0,1fr);align-items:center;height:34px}
.g-who{font-size:14px;color:var(--ink-3);transition:color .2s}
.g-who.on{color:var(--ink);font-weight:600}
.g-track{position:relative;height:20px;border-radius:4px;background:var(--wash)}
.g-bar{position:absolute;top:3px;bottom:3px;min-width:3px;border-radius:3px;background:var(--cobalt)}
.g-over{position:absolute;top:0;bottom:0;left:120px;right:0;pointer-events:none}
.g-stop{position:absolute;top:-4px;bottom:-4px;background:repeating-linear-gradient(135deg,rgb(11 18 51/.06) 0 5px,transparent 5px 10px);border-left:1px solid var(--line);border-right:1px solid var(--line);transition:opacity .4s}
.g-stop span{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:5px 7px;border-radius:7px;background:#fff;box-shadow:0 0 0 1px var(--line);font:500 11.5px/1.3 var(--sans);color:var(--ink-2);white-space:nowrap;text-align:center}
.g-resume{position:absolute;top:-6px;bottom:-6px;width:0;border-left:2px solid var(--fail-dot);transition:opacity .3s,transform .4s var(--ease)}
.g-head{position:absolute;top:-10px;bottom:-10px;left:0;width:2px;margin-left:-1px;background:var(--ink);opacity:0;transition:opacity .4s}
.g-axis{position:relative;height:30px;margin-left:120px;border-top:1px solid var(--line)}
.g-axis span{position:absolute;top:8px;transform:translateX(-50%);font:400 12px/1 var(--sans);color:var(--ink-3);white-space:nowrap}
.g-axis span:first-child{transform:none}
.g-axis span:last-child{transform:translateX(-100%)}
.legend{display:flex;flex-wrap:wrap;gap:8px 22px;margin-top:12px;font-size:13.5px;color:var(--ink-3)}
.legend span{display:inline-flex;align-items:center;gap:8px}
.legend i{display:inline-block;width:14px;height:10px;border-radius:2px;background:var(--cobalt)}
.legend i.st{background:repeating-linear-gradient(135deg,rgb(11 18 51/.16) 0 3px,transparent 3px 6px);box-shadow:inset 0 0 0 1px var(--line)}
.legend i.rs{width:0;height:14px;border-radius:0;border-left:2px solid var(--fail-dot);background:none}
.relay{display:flex;flex-wrap:wrap;margin:28px 0 0;padding:0;list-style:none;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.relay li{flex:1 1 120px;padding:14px 16px 14px 0}
.relay li+li{padding-left:16px;border-left:1px solid var(--line-2)}
.relay b{display:block;font-weight:600;font-size:14.5px}
.relay span{display:block;margin-top:2px;font-size:13px;color:var(--ink-3)}
.relay .back{color:var(--warn)}
details{margin-top:22px}
summary{cursor:pointer;font-weight:600;font-size:15px;color:var(--ink)}
summary:hover{color:var(--cobalt)}
.lanes{margin-top:12px}
.lane{display:grid;grid-template-columns:minmax(0,280px) minmax(0,1fr);gap:18px;padding:11px 0;border-top:1px solid var(--line-2);font-size:14px}
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--ink-2)}
.flow i{font-style:normal;color:var(--ink-4)}
.flow .pass{color:var(--pass);font-weight:600}.flow .fail{color:var(--fail);font-weight:600}.flow .warn{color:var(--warn);font-weight:600}

/* Tables */
.tscroll{overflow-x:auto}
.tscroll table{min-width:680px}
.tscroll th,.tscroll td{white-space:nowrap;overflow-wrap:normal}
table{width:100%;border-collapse:collapse;font-size:14.5px}
th{padding:0 16px 10px 0;border-bottom:1px solid var(--ink);text-align:left;font-weight:600;font-size:13.5px;color:var(--ink-2)}
td{padding:12px 16px 12px 0;border-bottom:1px solid var(--line-2);vertical-align:top;overflow-wrap:anywhere}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.state{display:inline-flex;align-items:center;gap:5px;font-weight:600;white-space:nowrap}
.state.pass{color:var(--pass)}.state.fail{color:var(--fail)}.state.warn{color:var(--warn)}.state.none{color:var(--ink-3)}
.since{font-size:13px;color:var(--ink-3);white-space:nowrap}

/* Cost and method */
.method{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:28px;margin-top:34px}
.method p{margin:0;font-size:14px;line-height:1.6;color:var(--ink-2)}
.method b{display:block;margin-bottom:4px;color:var(--ink)}

/* Footer */
.colophon{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:28px;align-items:end;margin-top:120px;padding:26px 0 64px;border-top:2px solid var(--ink)}
.colophon .bye{display:flex;align-items:center;gap:14px;font:400 34px/1.1 var(--serif);letter-spacing:-.02em}
.colophon .bye .mascot{width:36px;height:36px;border-radius:10px}
.colophon .meta{font-size:13.5px;line-height:1.7;color:var(--ink-3);text-align:right}
.colophon code{color:var(--ink-2)}

/* Motion: only with the script, never for readers who ask for less */
@keyframes rise{from{opacity:0;transform:translateY(.45em)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes draw{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes pop{0%{opacity:0;transform:scale(.2)}70%{opacity:1;transform:scale(1.25)}100%{opacity:1;transform:scale(1)}}
@keyframes blink{0%,45%{opacity:0}50%,95%{opacity:.9}100%{opacity:0}}
@keyframes lit{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}
@keyframes settle{0%,30%,60%{background:var(--fail-dot)}15%,45%{background:var(--wash-2)}100%{background:var(--pass-dot)}}
@keyframes stay{0%,40%{background:var(--fail-dot)}20%,60%{background:var(--wash-2)}100%{background:var(--fail-dot)}}
.js .mast .paper{animation:rise .9s var(--ease) both}
.js .mast .rules{animation:draw 1.1s .15s var(--ease) both}
.js .mast .dateline,.js .mast .mast-row{animation:fade .8s .35s both}
.js h1 .wd{animation:rise .8s calc(.25s + var(--i)*45ms) var(--ease) both}
.js .front-text{animation:fade .9s .7s both}
.js .picture{animation:fade .9s .5s both}
.js .figs[data-reveal]:not(.in){opacity:0}
.js .figs{transition:opacity .8s}
.js .sec:not(.in)::before{transform:scaleX(0)}
.js .sec>*{transition:opacity .8s .15s,transform .8s .15s var(--ease)}
.js .sec:not(.in)>*{opacity:0;transform:translateY(18px)}
.js .ba .dots i{opacity:0}
.js .ba.play .dots.before i{animation:pop .4s calc(var(--r)*70ms + var(--n)*16ms) var(--ease) both}
.dots i{position:relative}
.js .ba.run .dots.before i.f::after{content:"";position:absolute;inset:-1px;border-radius:inherit;background:var(--wash);animation:blink .6s calc(var(--n)*-97ms) infinite}
.js .ba .dots.after i:not(.on){opacity:1;background:transparent;border:0;box-shadow:inset 0 0 0 1.5px var(--line);border-radius:50%}
.js .ba .dots.after i.on{opacity:1;animation:pop .35s var(--ease) both}
.js .ba:not(.done) .ba-state{opacity:0;transform:translateX(-8px)}
.js .ba:not(.done) .ba-none{opacity:0}
.js .ba .ba-none{transition:opacity .5s}
.js .proof .dots i{opacity:0}
.js .in .proof .dots i,.js .in .steps .dots i{animation:pop .35s calc(var(--n)*22ms) var(--ease) both}
.js .in .proof .pr+.pr .dots i{animation-delay:calc(.5s + var(--n)*35ms)}
.js .steps .dots i{opacity:0}
.js .diff .ln.add,.js .diff .ln.del{background-size:0 100%}
.js .in .diff .ln.add,.js .in .diff .ln.del{background-size:100% 100%;transition-delay:calc(.3s + var(--k)*45ms)}
.js .tg .cell{opacity:0}
.js .in .tg .cell{animation:lit .45s var(--d) var(--ease) both}
.js .in .tg .cell.fixed{animation:lit .45s var(--d) var(--ease) both,settle 1.8s calc(var(--d) + 1.1s) both}
.js .in .tg .cell.needs{animation:lit .45s var(--d) var(--ease) both,stay 1.8s calc(var(--d) + 1.1s) both}
.js .night .g-track{clip-path:inset(-4px calc(100% - var(--p,100)*1%) -4px 0)}
.js .night.run .g-head{opacity:1}
.js .night .g-stop:not(.on),.js .night .g-resume:not(.on){opacity:0}
.js .night .g-resume:not(.on){transform:translateY(-8px)}

/* The spoken briefing */
.listen{margin-top:26px;padding:16px 18px 14px;border-radius:12px;background:var(--wash);box-shadow:inset 0 0 0 1px var(--line-2)}
.listen-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;margin:0 0 12px;font:600 15px/1.3 var(--sans);color:var(--ink)}
.listen-head span{font-weight:400;font-size:13.5px;color:var(--ink-3)}
.listen audio{display:block;width:100%;height:40px}
.listen details{margin-top:10px;font-size:14.5px;color:var(--ink-2)}
.listen summary{width:fit-content;cursor:pointer;font-weight:500;color:var(--cobalt)}
.listen details p{margin:8px 0 0;line-height:1.6}

/* Narrow screens */
@media (max-width:900px){
.page{padding:0 20px}
.paper{margin-top:22px}
.front{padding-top:36px}
.front-grid,.fix,.still,.cheat,.tg-wrap{grid-template-columns:minmax(0,1fr);gap:28px}
.method{grid-template-columns:minmax(0,1fr);gap:18px}
.sec{margin-top:76px}
.figs{grid-template-columns:1fr 1fr}
.fig{padding:18px 14px 20px 0;border-left:0;border-top:1px solid var(--line)}
.fig+.fig{padding-left:0;border-left:0}
.fig:nth-child(-n+2){border-top:0}
.fig:nth-child(2n){padding-left:16px;border-left:1px solid var(--line)}
.fig .v{font-size:40px}
.picture{padding:16px 14px 14px;margin:0 -6px}
.ba,.ba.sm{--dw:92px}
.ba-head,.ba-row{grid-template-columns:minmax(0,1fr) var(--dw) var(--dw);gap:8px 12px}
.ba-state{grid-column:1/-1}
.ba .dots{grid-template-columns:repeat(10,6px);gap:3px}
.ba .dots i{width:6px;height:6px}
.ba .dots.sm{grid-template-columns:repeat(20,3px);gap:1px}
.ba .dots.sm i{width:3px;height:3px}
.queue li{grid-template-columns:30px minmax(0,1fr)}
.queue li>:nth-child(3){grid-column:2}
.g-row{grid-template-columns:86px minmax(0,1fr)}
.g-over{left:86px}
.g-axis{margin-left:86px}
.g-stop span{display:none}
.g-axis span:not(:first-child):not(:last-child){display:none}
.lane{grid-template-columns:minmax(0,1fr);gap:6px}
.colophon{grid-template-columns:minmax(0,1fr)}
.colophon .meta{text-align:left}
}
@media print{
body{font-size:12.5px}
.page{max-width:none;padding:0}
.copy,.replay,.tick,.progress,.listen audio{display:none}
.sec{break-inside:auto;margin-top:40px}
.fix,.still,.cheat{break-inside:avoid}
.js *{animation:none!important;transition:none!important}
.js .sec>*,.js .figs{opacity:1!important;transform:none!important}
.js .sec::before{transform:none!important}
.js .dots i,.js .tg .cell{opacity:1!important}
.js .night .g-track{clip-path:none!important}
.js .night .g-stop,.js .night .g-resume{opacity:1!important;transform:none!important}
}
`;

/**
 * The page's behaviour, all optional: the report reads the same without it. Times and dates in the
 * reader's own zone, copy buttons, the review checklist (kept in this browser), and the motion: the
 * headline, the before-and-after replay, counting figures, and the night drawn by a moving playhead.
 */
export const REPORT_SCRIPT = `<script>
(function(){
  var d=document,still=!d.documentElement.classList.contains("js");
  var all=function(sel,el){return Array.prototype.slice.call((el||d).querySelectorAll(sel));};
  var zone="";try{zone=Intl.DateTimeFormat().resolvedOptions().timeZone||"";}catch(e){}
  all("time[data-clock]").forEach(function(t){var x=new Date(t.getAttribute("datetime"));if(!isNaN(x))t.textContent=x.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",hour12:false});});
  all("time[data-day]").forEach(function(t){var x=new Date(t.getAttribute("datetime"));if(!isNaN(x))t.textContent=x.toLocaleDateString([],{weekday:"long",day:"numeric",month:"long",year:"numeric"});});
  all("[data-zone]").forEach(function(e){if(zone)e.textContent="Times are in your time zone, "+zone+".";});
  d.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b||!navigator.clipboard)return;navigator.clipboard.writeText(b.getAttribute("data-copy")).then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy";},1500);});});

  // The review checklist, remembered in this browser for this run.
  var list=d.querySelector("[data-queue]");
  if(list){
    var key="miro-reviewed:"+list.getAttribute("data-queue"),seen={};
    try{seen=JSON.parse(localStorage.getItem(key)||"{}");}catch(e){}
    var boxes=all("input[data-review]",list),out=d.querySelector("[data-reviewed]"),bar=d.querySelector("[data-reviewed-bar]");
    var sync=function(){var n=0;boxes.forEach(function(b){b.closest("li").classList.toggle("done",b.checked);if(b.checked)n++;});if(out)out.textContent=n+" of "+boxes.length+" reviewed";if(bar)bar.style.setProperty("--done",boxes.length?n/boxes.length:0);};
    boxes.forEach(function(b){b.checked=!!seen[b.getAttribute("data-review")];b.addEventListener("change",function(){seen[b.getAttribute("data-review")]=b.checked;try{localStorage.setItem(key,JSON.stringify(seen));}catch(e){}sync();});});
    sync();
  }

  // Index every dot, diff line and test cell, for staggered motion.
  all(".dots").forEach(function(g){Array.prototype.forEach.call(g.children,function(i,n){i.style.setProperty("--n",n);});});
  all(".diff").forEach(function(g){all(".ln.add,.ln.del",g).forEach(function(l,k){l.style.setProperty("--k",Math.min(k,40));});});
  all(".tg").forEach(function(g){all(".cell",g).forEach(function(c){c.style.setProperty("--d",(Math.random()*0.9).toFixed(2)+"s");});});

  // The headline, word by word.
  var h=d.querySelector("h1[data-split]");
  if(h&&!still){var words=h.textContent.trim().split(/\\s+/);h.textContent="";words.forEach(function(w,i){var s=d.createElement("span");s.className="wd";s.style.setProperty("--i",i);s.textContent=w;h.appendChild(s);if(i<words.length-1)h.appendChild(d.createTextNode(" "));});}

  // Figures count up.
  var count=function(el){var to=+el.getAttribute("data-count");if(still||!to){el.textContent=String(to);return;}var t0=performance.now(),dur=900;var tick=function(now){var p=Math.min(1,(now-t0)/dur);el.textContent=String(Math.round(to*(1-Math.pow(1-p,3))));if(p<1)requestAnimationFrame(tick);};el.textContent="0";requestAnimationFrame(tick);};

  // The lead picture: detection's runs pop in, then each fix's verification reruns fill in, one rerun at a time.
  var ba=d.querySelector("[data-ba]"),baTimer=0;
  var playBA=function(){
    if(!ba)return;
    var rows=all(".ba-row",ba),label=ba.querySelector("[data-count-label]"),rest=label?label.getAttribute("data-rest"):"";
    rows.forEach(function(r,i){r.style.setProperty("--r",i);});
    var afters=rows.map(function(r){return all(".dots.after i",r);});
    var max=Math.max.apply(null,afters.map(function(a){return a.length;}).concat([0]));
    clearTimeout(baTimer);ba.classList.remove("play","run","done");afters.forEach(function(a){a.forEach(function(i){i.classList.remove("on");});});
    if(still||!max){afters.forEach(function(a){a.forEach(function(i){i.classList.add("on");});});ba.classList.add("done");return;}
    void ba.offsetWidth;ba.classList.add("play");
    var k=0,step=function(){k++;afters.forEach(function(a){if(a[k-1])a[k-1].classList.add("on");});if(label)label.textContent="Verification rerun "+k+" of "+max;if(k<max)baTimer=setTimeout(step,Math.max(40,2400/max));else baTimer=setTimeout(function(){ba.classList.remove("run");ba.classList.add("done");if(label)label.textContent=rest;},450);};
    baTimer=setTimeout(function(){ba.classList.add("run");step();},700+rows.length*70);
  };
  var replay=d.querySelector("[data-ba-replay]");if(replay)replay.addEventListener("click",playBA);

  // The night: a playhead runs across the chart and the bars appear behind it.
  var playNight=function(fig){
    var pieces=[];try{pieces=JSON.parse(fig.getAttribute("data-pieces")||"[]");}catch(e){}
    var out=fig.querySelector("[data-elapsed]"),head=fig.querySelector(".g-head"),marks=all(".g-stop,.g-resume",fig),rows=all(".g-row",fig);
    var at=function(p){for(var i=0;i<pieces.length;i++){var q=pieces[i];if(p<=q[0]+q[1])return q[2]+Math.max(0,p-q[0])/(q[1]||1)*(q[3]-q[2]);}return pieces.length?pieces[pieces.length-1][3]:0;};
    var two=function(n){return(n<10?"0":"")+n;};
    var cn='<span class="cn">:</span>',clock=function(ms){var s=Math.round(ms/1000);return Math.floor(s/3600)+cn+two(Math.floor(s%3600/60))+cn+two(s%60);};
    var set=function(p){fig.style.setProperty("--p",p.toFixed(2));if(head)head.style.left=p+"%";if(out)out.innerHTML=clock(at(p));marks.forEach(function(m){m.classList.toggle("on",+m.getAttribute("data-at")<=p+0.01);});rows.forEach(function(r){var on=all(".g-bar",r).some(function(b){var x=+b.getAttribute("data-x"),w=+b.getAttribute("data-w");return p>=x-0.4&&p<=x+w+0.4;});r.querySelector(".g-who").classList.toggle("on",on&&p<100);});};
    if(still){set(100);return;}
    fig.classList.add("run");var t0=performance.now(),dur=3600;
    var tick=function(now){var t=Math.min(1,(now-t0)/dur),e=t<.5?2*t*t:1-Math.pow(-2*t+2,2)/2;set(e*100);if(t<1)requestAnimationFrame(tick);else fig.classList.remove("run");};
    set(0);requestAnimationFrame(tick);
  };

  var started=function(el){
    all("[data-count]",el).forEach(count);
    if(el.hasAttribute("data-count"))count(el);
    all("[data-night]",el).forEach(playNight);
  };
  var reveal=all("[data-reveal]");
  if(still||!("IntersectionObserver" in window)){reveal.forEach(function(el){el.classList.add("in");});all("[data-night]").forEach(playNight);playBA();return;}
  var io=new IntersectionObserver(function(entries){entries.forEach(function(en){if(!en.isIntersecting)return;en.target.classList.add("in");io.unobserve(en.target);started(en.target);});},{rootMargin:"0px 0px -12% 0px",threshold:0.05});
  reveal.forEach(function(el){io.observe(el);});
  setTimeout(playBA,900);
})();
</script>`;

export interface ReportPage {
  title: string;
  /** The paper's name across the masthead, e.g. "The Morning Report". */
  paper: string;
  /** Run or shift id, shown top right. */
  chip: string;
  /** The morning the report is for (when the run finished). */
  dateIso: string;
  /** HTML items after the date in the dateline. */
  dateline: string[];
  /** Plain text: the finding, as the headline. */
  headline: string;
  /** HTML paragraph under the headline. */
  deck: string;
  /** HTML under the deck: what went wrong. */
  aside: string;
  /** HTML: the lead picture, beside the deck. */
  picture?: string;
  /** HTML: the ruled figures and any note under them. */
  summary: string;
  /** HTML: the sections. */
  body: string;
  /** HTML: the right side of the footer. */
  footer: string;
  /** The spoken briefing, shown under the deck: a player and its transcript. */
  briefing?: Briefing;
}

/** Roughly how long the briefing takes to say, at about 150 words a minute. */
const spokenSeconds = (text: string) => Math.max(5, Math.round((text.split(/\s+/).length / 150) * 60 / 5) * 5);

/** The player and transcript. The audio sits next to the HTML, so the page loads nothing from other sites. */
export function listenHtml(b: Briefing): string {
  if (!b.audioFile) return "";
  return `<div class="listen"><p class="listen-head">Listen to the briefing<span>about ${spokenSeconds(b.text)} seconds, the same words as the Morning Call</span></p><audio controls preload="none" src="${esc(encodeURIComponent(b.audioFile))}"></audio><details><summary>Read the transcript</summary><p>${esc(b.text)}</p></details></div>`;
}

/** The whole page: masthead, front page, sections and colophon. */
export function reportPage(p: ReportPage): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="color-scheme" content="light">
${REPORT_FONTS}
<script>document.documentElement.classList.add(window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches?"no-motion":"js")</script>
<style>${REPORT_CSS}</style></head>
<body><div class="page">
<header class="mast"><div class="mast-row"><span class="brand">${mascot("m1")}miro</span><span>${esc(p.chip)}</span></div>
<p class="paper">${esc(p.paper)}</p><div class="rules" aria-hidden="true"></div>
<p class="dateline">${dayTag(p.dateIso)}${p.dateline.map((item) => `<span>${item}</span>`).join("")}</p></header>
<main>
<section class="front"><h1 data-split>${esc(p.headline)}</h1>
<div class="front-grid${p.picture ? "" : " solo"}"><div class="front-text"><p class="deck">${p.deck}</p>${p.briefing ? listenHtml(p.briefing) : ""}${p.aside}</div>${p.picture ?? ""}</div>
${p.summary}
</section>
${p.body}
</main>
<footer class="colophon"><div class="bye">${mascot("m2")}Have a good day.</div><div class="meta">${p.footer}<br><span data-zone>Times are in UTC.</span></div></footer>
</div>
${REPORT_SCRIPT}
</body></html>
`;
}
