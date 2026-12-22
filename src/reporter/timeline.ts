import { AGENT_ROLES, type AgentRole, type HandoffLane } from "../tools/handoff.ts";
import { clockTag, esc, splitTestId } from "./reportTheme.ts";

/** A stretch of time, in epoch ms. */
export interface Span {
  from: number;
  to: number;
}

/** One coloured bar: an agent holding a test's work. */
export interface Segment extends Span {
  role: AgentRole;
}

/** Width, in % of the track, of an idle stretch drawn compressed, and the least width of a busy one. */
const GAP_WIDTH = 8;
const MIN_REGION = 5;
const MINUTE = 60_000;

const ms = (iso: string | undefined): number => (iso ? new Date(iso).getTime() : Number.NaN);

/**
 * What each agent held in one lane: from the time work reached it to the time it passed the work
 * on. A crash cuts a stretch: only the part after the resume is drawn, because nothing is known
 * about when the process died.
 */
export function laneSegments(lane: HandoffLane, resumes: number[]): Segment[] {
  const segments: Segment[] = [];
  for (let i = 0; i + 1 < lane.stages.length; i++) {
    const stage = lane.stages[i]!;
    let from = ms(stage.ts);
    const to = ms(lane.stages[i + 1]!.ts);
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) continue;
    for (const r of resumes) if (r > from && r < to) from = r;
    segments.push({ role: stage.role, from, to });
  }
  return segments;
}

/** Stretches inside [start, end] that no busy span covers, longer than `minGap`. */
export function idleGaps(busy: Span[], start: number, end: number, minGap: number): Span[] {
  const sorted = busy
    .map((b) => ({ from: Math.max(start, b.from), to: Math.min(end, b.to) }))
    .filter((b) => b.to >= b.from)
    .sort((a, b) => a.from - b.from);
  const gaps: Span[] = [];
  let reach = start;
  for (const b of sorted) {
    if (b.from - reach > minGap) gaps.push({ from: reach, to: b.from });
    reach = Math.max(reach, b.to);
  }
  if (end - reach > minGap) gaps.push({ from: reach, to: end });
  return gaps;
}

interface Piece extends Span {
  x: number;
  w: number;
  gap: boolean;
}

/** Maps a time to a position in % of the track, with idle gaps squeezed to a fixed width. */
export class TimeAxis {
  readonly pieces: Piece[];
  readonly gaps: Span[];

  constructor(start: number, end: number, gaps: Span[]) {
    this.gaps = gaps;
    const spans: { from: number; to: number; gap: boolean }[] = [];
    let cursor = start;
    for (const g of gaps) {
      spans.push({ from: cursor, to: g.from, gap: false }, { from: g.from, to: g.to, gap: true });
      cursor = g.to;
    }
    spans.push({ from: cursor, to: end, gap: false });
    const busy = spans.filter((s) => !s.gap);
    const room = 100 - gaps.length * GAP_WIDTH;
    const busyTime = busy.reduce((n, s) => n + (s.to - s.from), 0) || 1;
    const raw = busy.map((s) => Math.max(MIN_REGION, ((s.to - s.from) / busyTime) * room));
    const scale = room / raw.reduce((n, w) => n + w, 0);
    let x = 0;
    let b = 0;
    this.pieces = spans.map((s) => {
      const w = s.gap ? GAP_WIDTH : raw[b++]! * scale;
      const piece = { ...s, x, w };
      x += w;
      return piece;
    });
  }

  pos(t: number): number {
    const piece = this.pieces.find((p) => t <= p.to) ?? this.pieces.at(-1)!;
    const span = piece.to - piece.from;
    const into = span > 0 ? Math.min(1, Math.max(0, (t - piece.from) / span)) : 0;
    return Math.min(100, Math.max(0, piece.x + into * piece.w));
  }

  /** Clock labels: where busy stretches start, then round times inside them, never closer than `minDist` %. */
  ticks(minDist = 8): number[] {
    const busy = this.pieces.filter((p) => !p.gap);
    const busyTime = busy.reduce((n, p) => n + (p.to - p.from), 0);
    const step = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240].map((m) => m * MINUTE).find((s) => busyTime / s <= 7) ?? 240 * MINUTE;
    const candidates = busy.flatMap((p) => {
      const round: number[] = [];
      for (let t = Math.ceil(p.from / step) * step; t < p.to; t += step) round.push(t);
      return [p.from, ...round];
    });
    const kept: number[] = [];
    for (const t of candidates.sort((a, b) => a - b)) {
      const last = kept.at(-1);
      if (last === undefined || this.pos(t) - this.pos(last) >= minDist) kept.push(t);
    }
    return kept;
  }
}

const iso = (t: number) => new Date(t).toISOString();
const hhmm = (t: number) => iso(t).slice(11, 16);
const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);
const two = (n: number) => String(n).padStart(2, "0");

/** Elapsed time as h:mm:ss, the chart's clock. */
export function elapsedClock(msSinceStart: number): string {
  const s = Math.max(0, Math.round(msSinceStart / 1000));
  return `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

function stopLabel(g: Span, resumes: number[]): string {
  const mins = Math.round((g.to - g.from) / MINUTE);
  const length = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  const crashed = resumes.some((r) => Math.abs(r - g.to) < 2 * MINUTE);
  return `${crashed ? "Stopped" : "Idle"}<br>${length}`;
}

/** Spans that touch or nearly touch (within 1.5 s) become one. */
function merge(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && s.from <= last.to + 1500) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

export interface TimelineInput {
  startedAt: string;
  finishedAt: string;
  /** When detection handed its summary on: the end of the Runner's reruns. */
  detectionEnd?: string;
  /** What the Runner did, for its bar's tooltip, e.g. "20 shuffled reruns". */
  detectionLabel?: string;
  lanes: HandoffLane[];
  resumedAt: string[];
}

/**
 * When each agent held work, across every test: the Runner from the start to detection's hand-off,
 * each agent from receiving work to passing it on, and the Reporter from its last hand-off to the
 * end. A crash cuts a stretch at the resume, as in `laneSegments`.
 */
export function agentSpans(input: TimelineInput): Map<AgentRole, Span[]> {
  const start = ms(input.startedAt);
  const end = Math.max(ms(input.finishedAt), start + 1000);
  const resumes = input.resumedAt.map(ms).filter((t) => !Number.isNaN(t));
  const byRole = new Map<AgentRole, Span[]>();
  const add = (role: AgentRole, s: Span) => byRole.set(role, [...(byRole.get(role) ?? []), s]);
  const detectionEnd = ms(input.detectionEnd);
  if (!Number.isNaN(detectionEnd) && detectionEnd > start) {
    const from = Math.max(start, ...resumes.filter((r) => r < detectionEnd));
    add("runner", { from, to: detectionEnd });
  }
  for (const lane of input.lanes) for (const s of laneSegments(lane, resumes)) add(s.role, { from: s.from, to: s.to });
  const toReporter = input.lanes
    .flatMap((l) => l.stages.filter((st) => st.role === "reporter").map((st) => ms(st.ts)))
    .filter((t) => !Number.isNaN(t));
  if (toReporter.length) add("reporter", { from: Math.max(...toReporter), to: end });
  for (const [role, spans] of byRole) byRole.set(role, merge(spans));
  return byRole;
}

/**
 * The night as a chart: one row per agent, a bar wherever it held work. Long idle stretches (a
 * crash, or waiting) are squeezed and labelled so the work stays readable; red lines mark resumes.
 * The page's script runs a playhead across it, using the axis pieces in `data-pieces`.
 */
export function timelineHtml(input: TimelineInput): string {
  const start = ms(input.startedAt);
  const end = Math.max(ms(input.finishedAt), start + 1000);
  const resumes = input.resumedAt.map(ms).filter((t) => !Number.isNaN(t));
  const byRole = agentSpans(input);

  const busy: Span[] = [
    ...[...byRole.values()].flat(),
    ...[...resumes, end].map((t) => ({ from: t - 1000, to: t + 1000 })),
    ...input.lanes.flatMap((l) => l.stages.map((s) => ms(s.ts)).filter((t) => !Number.isNaN(t)).map((t) => ({ from: t, to: t }))),
  ];
  const minGap = Math.max(3 * MINUTE, (end - start) * 0.06);
  const axis = new TimeAxis(start, end, idleGaps(busy, start, end, minGap));
  const at = (t: number) => axis.pos(t).toFixed(2);

  const bar = (role: AgentRole, s: Span) => {
    const x = axis.pos(s.from);
    const w = Math.max(0.3, axis.pos(s.to) - x);
    const what = role === "runner" && input.detectionLabel ? `: ${input.detectionLabel}` : "";
    return `<span class="g-bar" data-x="${x.toFixed(2)}" data-w="${w.toFixed(2)}" style="left:${Math.min(x, 100 - w).toFixed(2)}%;width:${w.toFixed(2)}%" title="${esc(`${roleName(role)}${what}, ${hhmm(s.from)}–${hhmm(s.to)} UTC`)}"></span>`;
  };
  // The Caller is optional (the Morning Call): its row shows only on nights it worked.
  const rows = AGENT_ROLES.filter((role) => role !== "caller" || byRole.has(role)).map(
    (role) => `<div class="g-row"><span class="g-who">${roleName(role)}</span><div class="g-track">${(byRole.get(role) ?? []).map((s) => bar(role, s)).join("")}</div></div>`,
  ).join("");
  const stops = axis.gaps
    .map((g) => {
      const left = axis.pos(g.from);
      return `<div class="g-stop" data-at="${left.toFixed(2)}" style="left:${left.toFixed(2)}%;width:${(axis.pos(g.to) - left).toFixed(2)}%"><span>${stopLabel(g, resumes)}</span></div>`;
    })
    .join("");
  const resumeLines = resumes.map((r) => `<div class="g-resume" data-at="${at(r)}" style="left:${at(r)}%" title="Resumed at ${esc(hhmm(r))} UTC"></div>`).join("");

  const ticks = axis.ticks().filter((t) => axis.pos(t) < 92);
  const axisHtml = [...ticks, end].map((t) => `<span style="left:${at(t)}%">${clockTag(iso(t))}</span>`).join("");
  const pieces = axis.pieces.map((p) => [+p.x.toFixed(2), +p.w.toFixed(2), Math.round(p.from - start), Math.round(p.to - start)]);
  const legend = `<span><i></i>An agent holding the work</span><span><i class="st"></i>Stopped or idle, squeezed to fit</span>${resumes.length ? `<span><i class="rs"></i>Killed, then resumed from the last checkpoint</span>` : ""}`;
  return `<figure class="night" data-night data-pieces="${esc(JSON.stringify(pieces))}"><div class="night-top"><p class="elapsed"><b data-elapsed>${elapsedClock(end - start).replaceAll(":", `<span class="cn">:</span>`)}</b>from start to report</p></div><div class="gantt">${rows}<div class="g-over">${stops}${resumeLines}<div class="g-head"></div></div></div><div class="g-axis">${axisHtml}</div><figcaption class="legend">${legend}</figcaption></figure>`;
}
