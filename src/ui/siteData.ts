// Writes src/ui/public/data/run.json from the real run a1-check, so every number, dot and bar on the page
// comes from one recorded run. Run it with `npm run ui:data`.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handoffLanes, parseHandoffs } from "../tools/handoff.ts";
import { idleGaps, laneSegments, TimeAxis, type Span } from "../reporter/timeline.ts";

const ROOT = join(import.meta.dirname, "../..");
const RUN = join(ROOT, ".nightshift/runs/a1-check");
const LOG = join(ROOT, "runs/a1-check.jsonl");
const OUT = join(import.meta.dirname, "public/data/run.json");

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const humanize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replaceAll("-", " ");

const pipeline = json(join(RUN, "pipeline.json"));
const summary = json(join(RUN, "summary.json"));
const budget = json(join(RUN, "budget.json"));
const outcomes = readdirSync(join(RUN, "outcomes"))
  .sort((a, b) => a.localeCompare(b))
  .map((f) => json(join(RUN, "outcomes", f)));

const log = readFileSync(LOG, "utf8");
const events = log
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const t = (iso: string) => new Date(iso).getTime();
const start = t(pipeline.startedAt);
const end = Math.max(...events.map((e) => t(e.ts)));
const rel = (ms: number) => Math.round(ms - start);
const first = (type: string) => events.find((e) => e.type === type)?.ts;

// What each agent held, merged across tests: the same rule the Morning Report's timeline uses.
const resumes = (pipeline.resumedAt as string[]).map(t);
const lanes = handoffLanes(parseHandoffs(log));
const byRole = new Map<string, Span[]>();
for (const lane of lanes) {
  for (const s of laneSegments(lane, resumes)) {
    byRole.set(s.role, [...(byRole.get(s.role) ?? []), { from: s.from, to: s.to }]);
  }
}
const handoffs = events.filter((e) => e.type === "agent.handoff");
byRole.set("runner", [{ from: start, to: t(handoffs[0].ts) }]);
const lastReport = events.filter((e) => e.type === "report.written").at(-1);
const toReporter = handoffs.filter((e) => e.to === "reporter").at(-1);
if (lastReport && toReporter) byRole.set("reporter", [{ from: t(toReporter.ts), to: t(lastReport.ts) }]);

function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.from <= last.to + 1500) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

// The Morning Report's time axis: long idle stretches squeezed to a fixed width, positions in %.
const busy = [...[...byRole.values()].flat(), ...[...resumes, end].map((r) => ({ from: r - 1000, to: r + 1000 }))];
const idle = idleGaps(busy, start, end, Math.max(3 * 60_000, (end - start) * 0.06));
const axis = new TimeAxis(start, end, idle);
const pct = (ms: number) => Math.round(axis.pos(ms) * 100) / 100;

const ROLES = ["runner", "triage", "detective", "fixer", "gatekeeper", "verifier", "reporter"];
const agents = ROLES.map((role) => ({
  role,
  spans: merge(byRole.get(role) ?? []).map((s) => {
    const w = Math.round(Math.max(0.35, pct(s.to) - pct(s.from)) * 100) / 100;
    return [Math.min(pct(s.from), 100 - w), w];
  }),
}));
const gaps = idle.map((g) => ({ at: pct(g.from), w: Math.round((pct(g.to) - pct(g.from)) * 100) / 100, ms: g.to - g.from }));
// Pieces of the axis, to turn a position back into elapsed time. The last item is 1 for a squeezed gap.
const pieces = axis.pieces.map((p) => [
  Math.round(p.x * 100) / 100,
  Math.round(p.w * 100) / 100,
  rel(p.from),
  rel(p.to),
  p.gap ? 1 : 0,
]);

const outcomeOf = new Map(outcomes.map((o) => [o.testId, o]));
const flakyOf = new Map(summary.flaky.map((f: { id: string }) => [f.id, f]));
const tests = (summary.testIds as string[]).map((id) => {
  const [file, name] = id.split("::");
  const o = outcomeOf.get(id);
  const f = flakyOf.get(id) as { failures: number; runs?: number; total?: number } | undefined;
  const passed = o?.attempts.find((a: { status: string }) => a.status === "passed");
  return {
    file,
    name,
    failures: f?.failures ?? 0,
    runs: summary.totalRuns,
    state: !o ? "healthy" : o.status === "fixed" ? "fixed" : "needs",
    ...(o?.diagnosis ? { cause: humanize(o.diagnosis.category) } : {}),
    ...(passed
      ? {
          reviewer: passed.gate.intentReview.confidence,
          after: passed.verification.targetPasses,
          change: { files: passed.gate.filesChanged, lines: passed.gate.changedLines, summary: passed.gate.intentReview.summary },
        }
      : {}),
    ...(o && !passed ? { attempts: o.attempts.map((a: { status: string }) => a.status) } : {}),
  };
});

const data = {
  run: {
    id: pipeline.runId,
    repo: pipeline.config.repoDir,
    reruns: summary.totalRuns,
    verifyRuns: pipeline.config.verifyRuns,
    durationMs: rel(end),
    spendUsd: budget.spentUsd,
    calls: budget.calls,
    causes: json(join(RUN, "groups.json")).groups.length,
    resumedAt: resumes.map(rel),
  },
  // Where each agent first took over, as a position on the axis.
  phases: {
    runner: 0,
    triage: pct(t(handoffs[0].ts)),
    detective: pct(t(first("detective.start"))),
    fixer: pct(t(first("fixer.start"))),
    gatekeeper: pct(t(first("gate.decision"))),
    verifier: pct(t(first("verify.start"))),
    reporter: pct(lastReport ? t(lastReport.ts) : end),
  },
  resumes: resumes.map(pct),
  pieces,
  agents,
  gaps,
  tests,
};

writeFileSync(OUT, JSON.stringify(data, null, 1) + "\n");
console.log(`wrote ${OUT}: ${tests.length} tests, ${agents.length} agents, ${gaps.length} gaps`);
