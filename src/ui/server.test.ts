import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createUiServer } from "./server.ts";

const servers: ReturnType<typeof createUiServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(spawned: string[][] = []) {
  const root = tempDir("ui-root-");
  const server = createUiServer({
    rootDir: root,
    env: { PATH: "" },
    spawnFn: (args) => {
      spawned.push(args);
      return 0;
    },
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, type: res.headers.get("content-type") };
  };
  const rawStatus = (path: string, host: string) =>
    new Promise<number>((resolve, reject) => {
      const port = (server.address() as AddressInfo).port;
      const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  return { call, root, rawStatus };
}

function makeRepo(): string {
  const dir = tempDir("ui-repo-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^1" } }));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test", "a.test.ts"), "");
  return dir;
}

describe("Miro app server", () => {
  test("serves the app shell and lists services", async () => {
    const { call } = await start();
    const page = await call("/");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Add your repo.");
    const overview = await call("/api/overview");
    expect(overview.json.services.map((s: { id: string }) => s.id)).toEqual(["detect", "diagnose", "fix", "gate", "verify", "report"]);
    expect(overview.json.repos).toEqual([]);
  });

  test("serves every file the app shell links to, its own fonts included", async () => {
    const { call } = await start();
    const page = (await call("/")).text;
    const links = [...page.matchAll(/(?:href|src)="(\/[^"#]+)"/g)].map((m) => m[1]);
    expect(links).toEqual(expect.arrayContaining(["/app.css", "/app.js", "/img/logo.png", "/fonts/newsreader-italic.woff2"]));
    const css = (await call("/app.css")).text;
    const fonts = [...css.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)].map((m) => m[1]);
    expect(fonts).toHaveLength(4);
    for (const path of [...links, ...fonts]) expect((await call(path)).status, path).toBe(200);
    expect((await call("/fonts/inter.woff2")).type).toBe("font/woff2");
    // The example report is the committed report of run a1-check, served as is.
    const report = await call("/report/");
    expect(report.type).toContain("text/html");
    expect(report.text).toBe(readFileSync(join(import.meta.dirname, "../../reports/a1-check.html"), "utf8"));
    // The app loads nothing from other sites, so it also works offline.
    // Plain <a> links to other sites are fine: they load nothing.
    expect(page).not.toMatch(/src="https?:\/\//);
    expect(page).not.toMatch(/<link[^>]+href="https?:\/\//);
  });

  test("adds a local repo, rejects duplicates and bad input", async () => {
    const { call } = await start();
    const dir = makeRepo();
    const added = await call("/api/repos", "POST", { source: dir });
    expect(added.status).toBe(201);
    expect(added.json.testFiles).toBe(1);
    expect((await call("/api/repos", "POST", { source: dir })).status).toBe(400);
    expect((await call("/api/repos", "POST", { source: "/definitely/not/here" })).status).toBe(400);
    expect((await call("/api/repos", "POST", { source: "file:///etc" })).status).toBe(400);
    expect((await call("/api/repos", "POST", { source: tempDir("ui-empty-") })).json.error).toContain("package.json");
  });

  test("starts a run through the CLI with validated options, and refuses a second concurrent run", async () => {
    const spawned: string[][] = [];
    const { call } = await start(spawned);
    const repo = (await call("/api/repos", "POST", { source: makeRepo() })).json;
    expect((await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "hunt", reruns: 5000 })).status).toBe(400);
    const run = await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "detect", reruns: 20 });
    expect(run.status).toBe(201);
    expect(spawned[0]?.slice(0, 1)).toEqual(["start"]);
    expect(spawned[0]).toContain(repo.dir);
    // pid 0 from the stub means "not alive": the run reads as stopped, so it can be resumed.
    expect((await call(`/api/runs/${run.json.runId}`)).json.state).toBe("stopped");
  });

  test("run view shows the agent hand-off timeline from the run log", async () => {
    const { call, root } = await start();
    const repo = (await call("/api/repos", "POST", { source: makeRepo() })).json;
    const run = (await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "hunt", reruns: 20 })).json;
    expect(run.handoffs).toEqual([]);
    expect((await call("/api/overview")).json.defaultFixer).toBe("omega");

    mkdirSync(join(root, "runs"), { recursive: true });
    const line = (from: string, to: string) =>
      JSON.stringify({ ts: "2026-12-21T00:00:00Z", type: "agent.handoff", runId: run.runId, from, to, testId: "t::a", artifact: `${from} out` });
    writeFileSync(join(root, "runs", `${run.runId}.jsonl`), `${line("runner", "triage")}\n${line("triage", "detective")}\n`);
    const view = (await call(`/api/runs/${run.runId}`)).json;
    expect(view.handoffs).toHaveLength(1);
    expect(view.handoffs[0].stages.map((s: { role: string }) => s.role)).toEqual(["runner", "triage", "detective"]);
    expect(view.groups).toEqual([]);

    const runDir = join(root, ".nightshift", "runs", run.runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "groups.json"), JSON.stringify({ groups: [
      { groupId: "g-1", key: "k", lead: "t::a", members: ["t::a", "t::b"], openSonarIssues: 0, maxFailureRate: 0.2 },
      { groupId: "g-2", key: "k2", lead: "t::c", members: ["t::c"], openSonarIssues: 0, maxFailureRate: 0.1 },
    ] }));
    expect((await call(`/api/runs/${run.runId}`)).json.groups).toEqual([{ groupId: "g-1", lead: "t::a", members: ["t::a", "t::b"] }]);
  });

  test("a hunt waiting at the approval gate can be approved from the app, once", async () => {
    const spawned: string[][] = [];
    const { call, root } = await start(spawned);
    const repo = (await call("/api/repos", "POST", { source: makeRepo() })).json;
    const run = (await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "hunt", reruns: 20 })).json;
    expect(run.approval).toBeNull();
    expect((await call(`/api/runs/${run.runId}/approve`, "POST")).status).toBe(409);

    const runDir = join(root, ".nightshift", "runs", run.runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "pipeline-checkpoint.json"), JSON.stringify({ savedAt: "x", workflowRunId: "w", checkpoint: { phase: "waiting", nextNodeIds: ["human_approval"] } }));
    expect((await call(`/api/runs/${run.runId}`)).json.approval).toEqual({ waiting: true });

    expect(await call(`/api/runs/${run.runId}/approve`, "POST")).toMatchObject({ status: 200, json: { ok: true } });
    const args = spawned.at(-1) ?? [];
    expect(args.slice(0, 4)).toEqual(["approve", run.runId, "--via", "web"]);
    expect(args[4]).toBe("--by");
    expect(args[5]).toBeTruthy();

    writeFileSync(join(runDir, "approval.json"), JSON.stringify({ decision: "approved", by: "Kamran", via: "web", at: "2026-12-23T07:04:00Z", state: "done" }));
    expect((await call(`/api/runs/${run.runId}`)).json.approval.sentence).toBe("Approved by Kamran in the web app at 07:04 UTC.");
    expect((await call(`/api/runs/${run.runId}/approve`, "POST")).status).toBe(409);
    expect(spawned.filter((a) => a[0] === "approve")).toHaveLength(1);
  });

  test("run view ranks offenders and estimates the cost of flakiness from the detection summary", async () => {
    const { call, root } = await start();
    const repo = (await call("/api/repos", "POST", { source: makeRepo() })).json;
    const run = (await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "detect", reruns: 20 })).json;
    expect(run.impact).toBeNull();

    const runDir = join(root, ".nightshift", "runs", run.runId);
    mkdirSync(join(runDir, "outcomes"), { recursive: true });
    const flaky = [
      { id: "t::low", runs: 20, failures: 2, failureRate: 0.1, flaky: true },
      { id: "t::high", runs: 20, failures: 8, failureRate: 0.4, flaky: true },
    ];
    writeFileSync(join(runDir, "summary.json"), JSON.stringify({ runId: run.runId, repoDir: "r", totalRuns: 20, batches: 2, testsSeen: 5, suiteMs: 3_000, flaky, alwaysFailing: [], failingSeeds: {}, finishedAt: "x" }));
    writeFileSync(join(runDir, "outcomes", "001-t-high.json"), JSON.stringify({ testId: "t::high", status: "fixed", finalReason: "ok" }));

    const view = (await call(`/api/runs/${run.runId}`)).json;
    expect(view.impact.estimate).toBe(true);
    expect(view.impact.offenders.map((o: { id: string; fixed: boolean }) => [o.id, o.fixed])).toEqual([["t::high", true], ["t::low", false]]);
    expect(view.impact.before.pRed).toBeCloseTo(0.46);
    expect(view.impact.after.pRed).toBeCloseTo(0.1);
    expect(view.impact.saved.ciHoursPerMonth).toBeCloseTo((0.36 * 3_000 * 600) / 3.6e6);
  });

  test("starts an overnight shift and shows its cycles, status strip and cycle reports", async () => {
    const spawned: string[][] = [];
    const { call, root } = await start(spawned);
    const repo = (await call("/api/repos", "POST", { source: makeRepo() })).json;
    expect((await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "shift", hours: 99 })).status).toBe(400);
    expect((await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "shift", hours: 1, intervalMin: 0 })).status).toBe(400);
    const run = (await call(`/api/repos/${repo.id}/runs`, "POST", { mode: "shift", reruns: 20, hours: 0.5, intervalMin: 10, fixer: "omega" })).json;
    expect(run.mode).toBe("shift");
    const args = spawned[0] ?? [];
    expect(args[0]).toBe("shift");
    expect(args.slice(args.indexOf("--hours"), args.indexOf("--hours") + 4)).toEqual(["--hours", "0.5", "--interval", "10m"]);
    expect(args).toContain("--fixer");
    expect(run.shift).toMatchObject({ cycleCount: 0, cycles: [], history: [] });

    const shiftDir = join(root, ".nightshift", "runs", run.runId);
    mkdirSync(join(shiftDir, "cycles"), { recursive: true });
    writeFileSync(join(shiftDir, "shift.json"), JSON.stringify({ shiftId: run.runId, startedAt: "2026-12-21T00:00:00Z", endsAt: "2026-12-21T00:30:00Z", intervalMs: 600_000, cycleCount: 3, resumes: 1 }));
    const cycle = { cycle: 1, runId: `${run.runId}-c1`, status: "done", scheduledAt: "2026-12-21T00:00:00Z", startedAt: "2026-12-21T00:00:01Z", finishedAt: "x", flaky: 2, fixed: 1, rejected: 0, unresolved: 1, skipped: 0, rechecked: 0, regressions: [] };
    writeFileSync(join(shiftDir, "cycles", "cycle-00001.json"), JSON.stringify(cycle));
    const c1Dir = join(root, ".nightshift", "runs", `${run.runId}-c1`);
    mkdirSync(c1Dir, { recursive: true });
    writeFileSync(join(c1Dir, "summary.json"), JSON.stringify({ runId: `${run.runId}-c1`, repoDir: "r", totalRuns: 20, batches: 1, testsSeen: 4, flaky: [{ id: "t::a", runs: 20, failures: 4, failureRate: 0.2, flaky: true }], alwaysFailing: [], failingSeeds: {}, finishedAt: "x" }));
    mkdirSync(join(root, "runs"), { recursive: true });
    const entry = (testId: string, state: string, runId: string) => ({ testId, state, since: "2026-12-21T00:05:00Z", lastSeen: "x", transitions: [{ at: "x", runId, from: "healthy", to: state }] });
    writeFileSync(join(root, "runs", "history.json"), JSON.stringify({ version: 1, updatedAt: "x", appliedRuns: [], tests: {
      "t::a": entry("t::a", "fixed", `${run.runId}-c1`),
      "t::other": entry("t::other", "flaky", "another-run"),
    } }));
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "reports", `${run.runId}-c1.html`), "<p>cycle one</p>");

    const view = (await call(`/api/runs/${run.runId}`)).json;
    expect(view.dataRunId).toBe(`${run.runId}-c1`);
    expect(view.testsSeen).toBe(4);
    expect(view.shift.cycleCount).toBe(3);
    expect(view.shift.resumes).toBe(1);
    expect(view.shift.cycles).toEqual([{ cycle: 1, runId: `${run.runId}-c1`, status: "done", startedAt: "2026-12-21T00:00:01Z", fixed: 1, regressions: 0, hasReport: true }]);
    expect(view.shift.history).toEqual([{ testId: "t::a", state: "fixed", since: "2026-12-21T00:05:00Z" }]);

    const page = await call(`/api/runs/${run.runId}/${run.runId}-c1.html`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("cycle one");
    expect((await call(`/api/runs/${run.runId}/${run.runId}-c2.html`)).status).toBe(404);
    expect((await call(`/api/runs/${run.runId}/someone-else-c1.html`)).status).toBe(404);
  });

  test("blocks foreign hosts, non-JSON writes and path traversal", async () => {
    const { call, rawStatus } = await start();
    expect(await rawStatus("/api/overview", "evil.example")).toBe(403);
    expect(await rawStatus("/api/overview", "localhost:4174")).toBe(200);
    expect((await call("/..%2f..%2fpackage.json")).status).toBe(404);
    expect((await call("/api/repos", "POST", undefined, { "content-type": "text/plain" })).status).toBe(415);
  });
});
