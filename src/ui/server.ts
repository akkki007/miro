import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative, resolve, sep } from "node:path";
import { readJson, runPaths, writeJsonAtomic, assertRunId } from "../runner/runState.ts";
import type { DetectionSummary } from "../runner/detect.ts";
import { findTirion } from "../tools/binaries.ts";
import { handoffLanes, readHandoffs, type HandoffLane } from "../tools/handoff.ts";
import { loadHistory } from "../tools/history.ts";
import { estimateImpact } from "../tools/impact.ts";
import { loadCycles, type ShiftMeta } from "../workflow/shift.ts";
import { approvalSentence, type ApprovalRecord } from "../reporter/morningReport.ts";
import { userInfo } from "node:os";
import { RepoRegistry, type RepoRecord } from "./repos.ts";

export interface UiServerOptions {
  /** Night Shift root (where src/cli.ts lives). */
  rootDir?: string;
  stateDir?: string;
  logDir?: string;
  reportsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Test hook: replaces spawning the CLI. Returns a pid. */
  spawnFn?: (args: string[], outFile: string) => number;
}

interface UiRun {
  runId: string;
  repoId: string;
  mode: RunMode;
  fixer: "omega" | "tirion";
  reruns: number;
  /** Overnight shift only. */
  hours?: number;
  intervalMin?: number;
  startedAt: string;
  pid: number;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)]));
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const RUN_MODES = ["detect", "hunt", "shift"] as const;
type RunMode = (typeof RUN_MODES)[number];

/** The report file (without extension) a page name refers to: "report", or "<shift>-c<n>" for a shift cycle. */
function reportPageName(run: { runId: string; mode: RunMode }, page: string): string {
  if (page === "report") return run.runId;
  const prefix = `${run.runId}-c`;
  const cycle = run.mode === "shift" && page.startsWith(prefix) ? Number(page.slice(prefix.length)) : Number.NaN;
  if (!Number.isInteger(cycle) || cycle < 1 || cycle > 9999) throw new HttpError(404, "Not found.");
  return `${prefix}${cycle}`;
}

export function createUiServer(opts: UiServerOptions = {}): Server {
  const rootDir = opts.rootDir ?? resolve(import.meta.dirname, "../..");
  const stateDir = resolve(rootDir, opts.stateDir ?? ".nightshift");
  const logDir = resolve(rootDir, opts.logDir ?? "runs");
  const reportsDir = resolve(rootDir, opts.reportsDir ?? "reports");
  const publicDir = resolve(import.meta.dirname, "public");
  const env = opts.env ?? process.env;
  const repos = new RepoRegistry(stateDir);
  const assets = new Map<string, { type: string; body: Buffer }>(
    listFiles(publicDir).map((f) => [
      relative(publicDir, f).split(sep).join("/"),
      { type: MIME[extname(f)] ?? "application/octet-stream", body: readFileSync(f) },
    ]),
  );
  // The example Morning Report the page links to (/report/) is the committed report of run a1-check itself, not a copy.
  const exampleReport = resolve(import.meta.dirname, "../../reports/a1-check.html");
  if (existsSync(exampleReport)) assets.set("report/index.html", { type: MIME[".html"], body: readFileSync(exampleReport) });
  const runsIndex = join(stateDir, "ui-runs.json");
  // Hand-off lanes per run log, re-parsed only when the log grows (the page polls every 3 s).
  const laneCache = new Map<string, { size: number; lanes: HandoffLane[] }>();
  const lanesFor = (runId: string): HandoffLane[] => {
    const file = join(logDir, `${runId}.jsonl`);
    if (!existsSync(file)) return [];
    const size = statSync(file).size;
    const cached = laneCache.get(file);
    if (cached?.size === size) return cached.lanes;
    const lanes = handoffLanes(readHandoffs(file));
    laneCache.set(file, { size, lanes });
    return lanes;
  };
  const outDir = join(stateDir, "ui-out");

  const loadRuns = (): UiRun[] => (existsSync(runsIndex) ? readJson<UiRun[]>(runsIndex) : []);
  const saveRuns = (r: UiRun[]) => writeJsonAtomic(runsIndex, r);

  const spawnCli =
    opts.spawnFn ??
    ((args: string[], outFile: string): number => {
      mkdirSync(outDir, { recursive: true });
      const fd = openSync(outFile, "a");
      // Detached so a UI restart never kills (or interrupts) an overnight run.
      const child = spawn(process.execPath, [join(rootDir, "src/cli.ts"), ...args], {
        cwd: rootDir,
        detached: true,
        stdio: ["ignore", fd, fd],
        env: { ...process.env, ...env },
      });
      child.unref();
      closeSync(fd);
      return child.pid ?? 0;
    });

  function services() {
    const hasModel = Boolean(env.OPENAI_API_KEY || env.OPENROUTER_API_KEY || env.OMEGA_MODEL_API_KEY);
    const hasTirion = Boolean(findTirion(env));
    return [
      {
        id: "detect",
        name: "Detect",
        tagline: "Reruns your suite in shuffled order",
        description: "Runs your whole test suite hundreds of times with random ordering and flags every test that sometimes fails and sometimes passes. Saves progress after every batch.",
        powered: "Omega",
        ready: true,
        readiness: "Ready. No API key needed.",
      },
      {
        id: "diagnose",
        name: "Diagnose",
        tagline: "Finds the root cause",
        description: "A read-only Detective agent reads the failing test, its code and the failing seeds, then names the real cause: a race, shared state, a timer or a random value.",
        powered: "Omega",
        ready: hasModel,
        readiness: hasModel ? "Ready" : "Needs OPENAI_API_KEY or OPENROUTER_API_KEY in .env",
      },
      {
        id: "fix",
        name: "Fix",
        tagline: "Smallest real change",
        description: "A Fixer edits an isolated copy of your repo, never your working tree. It can run on the Omega model agent or hand the work to Tirion.",
        powered: "Tirion",
        ready: hasModel || hasTirion,
        readiness: hasTirion ? "Tirion found on PATH" : hasModel ? "Using the Omega model agent. Install Tirion to use it." : "Needs a model key or the Tirion CLI",
      },
      {
        id: "gate",
        name: "Gatekeeper",
        tagline: "Rejects cheat fixes",
        description: "Three layers: deterministic rules that block skips, retries, longer timeouts and loosened assertions; an independent reviewer agent; and the SonarQube quality gate.",
        powered: "SonarQube",
        ready: true,
        readiness: env.SONAR_TOKEN ? "SonarQube gate connected" : "Rules and reviewer active. Add SONAR_TOKEN for the quality gate.",
      },
      {
        id: "verify",
        name: "Verify",
        tagline: "200 shuffled reruns",
        description: "Every fix must pass 200 shuffled reruns, including the exact seeds that failed before, with no regressions in healthy tests.",
        powered: "Omega",
        ready: true,
        readiness: "Ready",
      },
      {
        id: "report",
        name: "Morning report",
        tagline: "You approve, nothing auto-merges",
        description: "Opens one pull request per verified fix and writes an honest Morning Report, including what failed. Waits for your approval.",
        powered: "Omega",
        ready: true,
        readiness: "Ready",
      },
    ];
  }

  const defaultFixer = (): UiRun["fixer"] => (findTirion(env) ? "tirion" : "omega");

  /** A shift's progress, its per-test status strip, and the cycle whose results the view shows (the latest with data). */
  function shiftView(run: UiRun) {
    const shiftFile = join(runPaths(stateDir, run.runId).dir, "shift.json");
    const meta = existsSync(shiftFile) ? readJson<ShiftMeta>(shiftFile) : undefined;
    const cycles = loadCycles(stateDir, run.runId);
    const started = [...Array(meta?.cycleCount ?? 0).keys()].map((i) => `${run.runId}-c${i + 1}`).filter((id) => existsSync(runPaths(stateDir, id).summary));
    const history = loadHistory(join(logDir, "history.json"));
    const strip = Object.values(history.tests)
      .filter((e) => e.transitions.some((t) => t.runId.startsWith(`${run.runId}-c`)))
      .map((e) => ({ testId: e.testId, state: e.state, since: e.since }));
    return {
      dataRunId: started.at(-1),
      shift: {
        cycleCount: meta?.cycleCount ?? 0,
        endsAt: meta?.endsAt,
        intervalMs: meta?.intervalMs,
        resumes: meta?.resumes ?? 0,
        cycles: cycles.map((c) => ({ cycle: c.cycle, runId: c.runId, status: c.status, startedAt: c.startedAt ?? c.scheduledAt, fixed: c.fixed, regressions: c.regressions.length, hasReport: existsSync(join(reportsDir, `${c.runId}.html`)) })),
        history: strip,
      },
    };
  }

  function runView(run: UiRun) {
    const repo = repos.get(run.repoId);
    const shift = run.mode === "shift" ? shiftView(run) : undefined;
    // A shift shows the results of its latest cycle that has data.
    const dataRunId = shift ? (shift.dataRunId ?? run.runId) : run.runId;
    const paths = runPaths(stateDir, dataRunId);
    const meta = existsSync(paths.meta) ? readJson<{ batchCount: number; reruns: number }>(paths.meta) : undefined;
    const batchesDone = existsSync(paths.batchesDir) ? readdirSync(paths.batchesDir).filter((f) => f.endsWith(".json")).length : 0;
    const summary = existsSync(paths.summary) ? readJson<DetectionSummary>(paths.summary) : undefined;
    const reportPath = join(reportsDir, `${run.runId}.md`);
    const alive = run.pid > 0 && isAlive(run.pid);
    const finished = run.mode === "detect" ? Boolean(summary) : existsSync(reportPath);
    const lanes = lanesFor(dataRunId);
    const outcomesDir = join(paths.dir, "outcomes");
    const outcomes = existsSync(outcomesDir) ? readdirSync(outcomesDir).filter((f) => f.endsWith(".json")).map((f) => readJson<{ testId: string; status: string; finalReason: string }>(join(outcomesDir, f))) : [];
    const state = alive ? "running" : finished ? "finished" : "stopped";
    const groupsFile = join(paths.dir, "groups.json");
    const groups = existsSync(groupsFile)
      ? readJson<{ groups: { groupId: string; lead: string; members: string[] }[] }>(groupsFile)
          .groups.filter((g) => g.members.length > 1)
          .map(({ groupId, lead, members }) => ({ groupId, lead, members }))
      : [];
    const pipelineFile = join(paths.dir, "pipeline.json");
    const ciRunsPerMonth = existsSync(pipelineFile)
      ? readJson<{ config?: { ciRunsPerMonth?: number } }>(pipelineFile).config?.ciRunsPerMonth
      : undefined;
    const impact = summary
      ? estimateImpact({
          flaky: summary.flaky,
          suiteMs: summary.suiteMs,
          ciRunsPerMonth,
          fixedIds: outcomes.filter((o) => o.status === "fixed").map((o) => o.testId),
        })
      : null;
    return {
      ...run,
      repoName: repo?.name ?? run.repoId,
      state,
      batchesDone,
      batchCount: meta?.batchCount ?? 0,
      flaky: summary?.flaky ?? [],
      testsSeen: summary?.testsSeen ?? 0,
      outcomes: outcomes.map((o) => ({ testId: o.testId, status: o.status, reason: o.finalReason })),
      hasReport: existsSync(reportPath),
      handoffs: lanes,
      ...(shift ? { shift: shift.shift, dataRunId } : {}),
      groups,
      impact,
      approval: run.mode === "hunt" && !alive ? approvalView(paths.dir) : null,
    };
  }

  /** A hunt's approval gate: waiting for a decision, or the decision made (from the CLI, the phone or here). */
  function approvalView(runDir: string): { waiting: true } | { decided: ApprovalRecord; sentence: string } | null {
    const decidedFile = join(runDir, "approval.json");
    if (existsSync(decidedFile)) {
      const decided = readJson<ApprovalRecord>(decidedFile);
      return { decided, sentence: approvalSentence(decided) };
    }
    const checkpointFile = join(runDir, "pipeline-checkpoint.json");
    if (!existsSync(checkpointFile)) return null;
    const cp = readJson<{ checkpoint?: { phase?: string; nextNodeIds?: string[] } }>(checkpointFile).checkpoint;
    return cp?.phase === "waiting" && cp.nextNodeIds?.includes("human_approval") ? { waiting: true } : null;
  }

  function tail(file: string, lines = 40): string {
    if (!existsSync(file)) return "";
    return readFileSync(file, "utf8").split("\n").slice(-lines).join("\n");
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const ctype = req.headers["content-type"] ?? "";
    if (!ctype.includes("application/json")) throw new HttpError(415, "Expected application/json");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 64 * 1024) throw new HttpError(413, "Request too large");
      chunks.push(c as Buffer);
    }
    if (chunks.length === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
  }

  const intIn = (v: unknown, fallback: number, min: number, max: number): number => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Value must be a whole number between ${min} and ${max}.`);
    return n;
  };

  const numIn = (v: unknown, fallback: number, min: number, max: number): number => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `Value must be a number between ${min} and ${max}.`);
    return n;
  };

  function startRun(repo: RepoRecord, body: Record<string, unknown>): ReturnType<typeof runView> {
    const mode = RUN_MODES.find((m) => m === body.mode) ?? "hunt";
    const fixer = body.fixer === "tirion" || body.fixer === "omega" ? body.fixer : defaultFixer();
    const reruns = intIn(body.reruns, 50, 2, 1000);
    const batchSize = Math.min(intIn(body.batchSize, 10, 1, 100), reruns);
    const verifyRuns = intIn(body.verifyRuns, 200, 1, 1000);
    // A shift's cycle runs are "<id>-c<n>", so its id is kept shorter.
    const runId = assertRunId(`${repo.id.slice(0, mode === "shift" ? 40 : 53)}-${randomBytes(3).toString("hex")}`);
    const args = [mode === "detect" ? "start" : mode, "--run-id", runId, "--repo", repo.dir, "--reruns", String(reruns), "--batch-size", String(batchSize)];
    if (mode !== "detect") args.push("--verify-runs", String(verifyRuns), "--fixer", fixer);
    const hours = mode === "shift" ? numIn(body.hours, 7, 0.01, 24) : undefined;
    const intervalMin = mode === "shift" ? intIn(body.intervalMin, 45, 1, 240) : undefined;
    if (mode === "shift") args.push("--hours", String(hours), "--interval", `${intervalMin}m`);
    const pid = spawnCli(args, join(outDir, `${runId}.out`));
    const run: UiRun = { runId, repoId: repo.id, mode, fixer, reruns, startedAt: new Date().toISOString(), pid, ...(mode === "shift" ? { hours, intervalMin } : {}) };
    saveRuns([...loadRuns(), run]);
    return runView(run);
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      if (method === "GET" && path === "/api/overview") {
        return send(200, { services: services(), repos: repos.list(), runs: loadRuns().map(runView).reverse(), defaultFixer: defaultFixer() });
      }
      if (method === "POST" && path === "/api/repos") {
        const body = await readBody(req);
        try {
          return send(201, await repos.add(String(body.source ?? "")));
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      const repoMatch = /^\/api\/repos\/([a-z0-9-]+)(\/runs)?$/.exec(path);
      if (repoMatch) {
        const repo = repos.get(repoMatch[1] ?? "");
        if (!repo) throw new HttpError(404, "Repository not found.");
        if (method === "DELETE" && !repoMatch[2]) {
          repos.remove(repo.id);
          return send(200, { ok: true });
        }
        if (method === "POST" && repoMatch[2]) {
          if (loadRuns().some((r) => r.repoId === repo.id && runView(r).state === "running")) {
            throw new HttpError(409, "A run is already in progress for this repository.");
          }
          return send(201, startRun(repo, await readBody(req)));
        }
      }
      // A run's HTML report (/api/runs/<id>/report.html) or, for a shift, a cycle's report as the shift
      // report links it (/api/runs/<shift>/<shift>-c<n>.html).
      const pageMatch = /^\/api\/runs\/([a-z0-9-]+)\/([a-z0-9-]+)\.html$/.exec(path);
      if (method === "GET" && pageMatch) {
        // The file name comes from our own run index and a number, not from the request.
        const known = loadRuns().find((r) => r.runId === pageMatch[1]);
        if (!known) throw new HttpError(404, "Run not found.");
        const file = join(reportsDir, `${reportPageName(known, pageMatch[2] ?? "")}.html`);
        if (!existsSync(file)) throw new HttpError(404, "No report yet.");
        res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
        res.end(readFileSync(file));
        return;
      }
      const runMatch = /^\/api\/runs\/([a-z0-9-]+)(\/(stop|resume|report|approve))?$/.exec(path);
      if (runMatch) {
        const run = loadRuns().find((r) => r.runId === runMatch[1]);
        if (!run) throw new HttpError(404, "Run not found.");
        const action = runMatch[3];
        if (method === "GET" && !action) {
          return send(200, { ...runView(run), log: tail(join(logDir, `${run.runId}.jsonl`)), output: tail(join(outDir, `${run.runId}.out`), 20) });
        }
        if (method === "GET" && action === "report") {
          const file = join(reportsDir, `${run.runId}.md`);
          if (!existsSync(file)) throw new HttpError(404, "No report yet.");
          return send(200, { markdown: readFileSync(file, "utf8") });
        }
        if (method === "POST" && action === "stop") {
          if (run.pid > 0 && isAlive(run.pid)) process.kill(run.pid, "SIGTERM");
          return send(200, { ok: true });
        }
        if (method === "POST" && action === "approve") {
          // Same decision path as the CLI and the phone: `nightshift approve`, recorded as made in the web app.
          const view = runView(run);
          if (!(view.approval && "waiting" in view.approval)) throw new HttpError(409, "This run is not waiting for approval.");
          const pid = spawnCli(["approve", run.runId, "--via", "web", "--by", userInfo().username], join(outDir, `${run.runId}.out`));
          saveRuns(loadRuns().map((r) => (r.runId === run.runId ? { ...r, pid } : r)));
          return send(200, { ok: true });
        }
        if (method === "POST" && action === "resume") {
          if (runView(run).state === "running") throw new HttpError(409, "Run is still active.");
          const pid = spawnCli(["resume", run.runId, ...(run.mode === "detect" ? [] : ["--fixer", run.fixer])], join(outDir, `${run.runId}.out`));
          saveRuns(loadRuns().map((r) => (r.runId === run.runId ? { ...r, pid } : r)));
          return send(200, { ok: true });
        }
      }
      throw new HttpError(404, "Not found.");
    }

    // Static assets from src/ui/public. "/" is the app shell.
    if (method !== "GET") throw new HttpError(405, "Method not allowed.");
    // Static files are read once at startup, so no file system path is ever built from the request.
    // A path ending in "/" (like /report/) is that folder's index.html.
    const wanted = `${path.replace(/^\/+/, "")}${path.endsWith("/") ? "index.html" : ""}`;
    const asset = assets.get(wanted);
    if (!asset) throw new HttpError(404, "Not found.");
    res.writeHead(200, { "content-type": asset.type, "cache-control": "no-cache" });
    res.end(asset.body);
  }

  return createServer((req, res) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    // Only answer to loopback hostnames: blocks DNS-rebinding from other sites.
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    route(req, res, url).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof HttpError ? err.message : "Something went wrong on the server.";
      if (status === 500) console.error(err);
      if (!res.headersSent) res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: message }));
    });
  });
}

// `node src/ui/server.ts [port]`
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const root = resolve(import.meta.dirname, "../..");
  if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));
  const port = Number(process.argv[2] ?? process.env.PORT ?? 4174);
  createUiServer().listen(port, "127.0.0.1", () => {
    console.log(`Miro is running at http://127.0.0.1:${port}`);
  });
}
