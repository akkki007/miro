import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { pipelinePaths, resumeNightShift, startNightShift } from "../workflow/nightshift.ts";
import { callConfigFromEnv, callEnabled, checkPhoneNumber, DEFAULT_VOICE, placeCallOnce, type CallFetchFn } from "./phoneCall.ts";
import { fakeTwilio, OWNER, SID, TOKEN, TWILIO_NUMBER } from "./testHelpers.ts";

const config = (fetchFn: CallFetchFn) => ({ accountSid: SID, authToken: TOKEN, from: TWILIO_NUMBER, to: OWNER, voice: DEFAULT_VOICE, fetchFn });

describe("phone call settings", () => {
  test("needs all four settings; the voice has a default", () => {
    const full = { TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: TWILIO_NUMBER, NIGHTSHIFT_CALL_TO: ` ${OWNER} ` };
    expect(callConfigFromEnv(full)).toEqual({ accountSid: SID, authToken: TOKEN, from: TWILIO_NUMBER, to: OWNER, voice: DEFAULT_VOICE });
    expect(callConfigFromEnv({ ...full, NIGHTSHIFT_CALL_VOICE: "Polly.Kajal-Neural" }).voice).toBe("Polly.Kajal-Neural");
    expect(callConfigFromEnv({ ...full, NIGHTSHIFT_CALL_TO: "" })).toEqual({});
    expect(callEnabled(callConfigFromEnv({}))).toBe(false);
    expect(callEnabled(callConfigFromEnv(full))).toBe(true);
  });

  test("accepts only E.164 phone numbers", () => {
    expect(checkPhoneNumber(OWNER, "X")).toBe(OWNER);
    for (const bad of ["9876543210", "+0123456789", "+91 98765 43210", "+1234567", "+1234567890123456"]) {
      expect(() => checkPhoneNumber(bad, "NIGHTSHIFT_CALL_TO")).toThrow("NIGHTSHIFT_CALL_TO must be a phone number in E.164 format");
    }
  });
});

describe("placing the call", () => {
  test("calls once with the briefing; a second call, or a crash mid-request, never calls again", async () => {
    const dir = tempDir("ns-call-");
    const log = createLogger(join(dir, "log.jsonl"));
    const statePath = join(dir, "call.json");
    const { calls, fetchFn } = fakeTwilio();
    const twiml = () => "<Response><Say>hi</Say></Response>";

    expect(await placeCallOnce({ statePath, config: config(fetchFn), twiml, log, runId: "r1" })).toMatchObject({ state: "placed", callSid: "CA123", status: 201 });
    expect(await placeCallOnce({ statePath, config: config(fetchFn), twiml, log, runId: "r1" })).toMatchObject({ state: "skipped", reason: "already placed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Calls.json`);
    expect(calls[0]?.auth).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`);
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ To: OWNER, From: TWILIO_NUMBER, Twiml: "<Response><Say>hi</Say></Response>" });

    // A process that died after recording the attempt may already have rung the phone: never again.
    writeFileSync(statePath, JSON.stringify({ state: "dialing", at: "2026-12-22T00:00:00Z" }));
    expect(await placeCallOnce({ statePath, config: config(fetchFn), twiml, log, runId: "r1" })).toMatchObject({ state: "skipped", reason: "already dialing" });
    expect(calls).toHaveLength(1);
  });

  test("records Twilio's reason for a rejection, without the token or phone numbers", async () => {
    const dir = tempDir("ns-call-fail-");
    const logPath = join(dir, "log.jsonl");
    const log = createLogger(logPath);
    const statePath = join(dir, "call.json");

    const unverified = fakeTwilio(() => ({ ok: false, status: 400, body: JSON.stringify({ code: 21219, message: `The number ${OWNER} is unverified.` }) }));
    expect(await placeCallOnce({ statePath, config: config(unverified.fetchFn), twiml: () => "x", log, runId: "r1" })).toEqual({
      state: "failed",
      at: expect.any(String),
      status: 400,
      error: "Twilio error 21219: The number <owner phone> is unverified.",
    });

    rmSync(statePath);
    const down = fakeTwilio(() => new Error(`connect ECONNREFUSED (${TOKEN}) ${TWILIO_NUMBER}`));
    expect(await placeCallOnce({ statePath, config: config(down.fetchFn), twiml: () => "x", log, runId: "r2" })).toMatchObject({
      state: "failed",
      error: "connect ECONNREFUSED (<token>) <twilio number>",
    });

    rmSync(statePath);
    const auth = fakeTwilio(() => ({ ok: false, status: 401, body: "not json" }));
    expect(await placeCallOnce({ statePath, config: config(auth.fetchFn), twiml: () => "x", log, runId: "r3" })).toMatchObject({ state: "failed", status: 401, error: "Twilio answered HTTP 401" });

    const text = readFileSync(logPath, "utf8") + readFileSync(statePath, "utf8");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(OWNER);
    expect(text).not.toContain(TWILIO_NUMBER);
  });

  test("a bad number is recorded as failed and never sent", async () => {
    const dir = tempDir("ns-call-bad-");
    const statePath = join(dir, "call.json");
    const { calls, fetchFn } = fakeTwilio();
    const result = await placeCallOnce({ statePath, config: { ...config(fetchFn), to: "98765 43210" }, twiml: () => "x", log: createLogger(join(dir, "l.jsonl")), runId: "r1" });
    expect(result).toMatchObject({ state: "failed", error: "NIGHTSHIFT_CALL_TO must be a phone number in E.164 format, like +919876543210" });
    expect(calls).toHaveLength(0);
  });

  test("without settings nothing is called or recorded", async () => {
    const dir = tempDir("ns-call-off-");
    const statePath = join(dir, "call.json");
    expect(await placeCallOnce({ statePath, config: {}, twiml: () => "x", log: createLogger(join(dir, "l.jsonl")), runId: "r1" })).toEqual({ state: "skipped", reason: "no call configured" });
    expect(existsSync(statePath)).toBe(false);
  });

  test("two-way when the voice server answers its health check, one-way when it doesn't", async () => {
    const dir = tempDir("ns-call-mode-");
    const logPath = join(dir, "l.jsonl");
    const log = createLogger(logPath);
    const checked: string[] = [];
    const place = async (name: string, up: boolean) => {
      const twilio = fakeTwilio();
      const healthFn = async (url: string) => (checked.push(url), up);
      const result = await placeCallOnce({ statePath: join(dir, `${name}.json`), config: { ...config(twilio.fetchFn), voiceUrl: "https://voice.example", healthFn }, twiml: () => "<Response/>", log, runId: name });
      return { result, form: Object.fromEntries(twilio.calls[0]!.form), state: JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) };
    };

    const twoWay = await place("up", true);
    expect(twoWay.form).toMatchObject({ To: OWNER, From: TWILIO_NUMBER });
    expect(twoWay.form.Url).toMatch(/^https:\/\/voice\.example\/voice\/answer\?t=[0-9a-f]{48}$/);
    expect(twoWay.state).toMatchObject({ state: "placed", mode: "two-way" });
    // The per-call URL secret is stored with the call (so the voice server can check it) and never logged.
    expect((twoWay.state as { token?: string }).token).toBe(new URL(twoWay.form.Url).searchParams.get("t"));
    expect(checked).toEqual(["https://voice.example/voice/health"]);

    const oneWay = await place("down", false);
    expect(oneWay.form).toEqual({ To: OWNER, From: TWILIO_NUMBER, Twiml: "<Response/>" });
    expect(oneWay.state).toMatchObject({ state: "placed", mode: "one-way" });
    const logText = readFileSync(logPath, "utf8");
    expect(logText).toContain('"type":"call.voice_unreachable","runId":"down"');
    expect(logText).toContain('"type":"call.dialing","runId":"up","mode":"two-way"');
  });

  test("the voice URL comes from NIGHTSHIFT_VOICE_PUBLIC_URL, and a bad one is ignored", () => {
    const base = { TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: TWILIO_NUMBER, NIGHTSHIFT_CALL_TO: OWNER };
    expect(callConfigFromEnv({ ...base, NIGHTSHIFT_VOICE_PUBLIC_URL: "https://abc.trycloudflare.com/" }).voiceUrl).toBe("https://abc.trycloudflare.com");
    expect(callConfigFromEnv({ ...base, NIGHTSHIFT_VOICE_PUBLIC_URL: "http://abc.trycloudflare.com" }).voiceUrl).toBeUndefined();
    expect(callConfigFromEnv(base).voiceUrl).toBeUndefined();
  });
});

/** A healthy suite needs no model; any call fails the test. */
const unused: ModelProvider = {
  id: "unused",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model call expected");
  },
};

const healthy: RunTestsFn = async (opts) => ({
  results: [{ id: "test/a.test.ts::a", file: "test/a.test.ts", name: "a", status: "passed", durationMs: 2 }],
  reportPath: join(opts.outputDir, "missing.json"),
  exitCode: 0,
});

function huntEnv(dir: string, fetchFn: CallFetchFn, call = true) {
  return {
    stateDir: join(dir, "state"),
    logDir: join(dir, "logs"),
    reportsDir: join(dir, "reports"),
    runTestsFn: healthy,
    fixerBackend: "omega" as const,
    detectiveProvider: unused,
    fixerProvider: unused,
    reviewerProvider: unused,
    ...(call ? { call: config(fetchFn) } : {}),
  };
}
const huntConfig = (dir: string) => ({ repoDir: dir, runner: "vitest" as const, reruns: 2, batchSize: 1, verifyRuns: 2, maxFixAttempts: 1, budgetUsd: 1, testTimeoutMs: 10_000 });

test("a hunt phones the owner once after its report, even when a resume re-runs the workflow", { timeout: 30_000 }, async () => {
  const dir = tempDir("ns-call-run-");
  const { calls, fetchFn } = fakeTwilio();
  const env = huntEnv(dir, fetchFn);

  const first = await startNightShift(huntConfig(dir), env, "call-run");
  expect(first.error ?? first.status).toBe("awaiting_approval");
  expect(calls).toHaveLength(1);
  const twiml = calls[0]!.form.get("Twiml") ?? "";
  expect(twiml).toContain('<Say voice="Polly.Joanna">Good morning. This is Miro with your night shift report.');
  expect(twiml).toContain("found no flaky tests");

  // Simulate a crash after the call but before Omega saved the checkpoint: the resume re-runs every step.
  rmSync(pipelinePaths(env.stateDir, "call-run").pipelineCheckpoint);
  const second = await resumeNightShift("call-run", env);
  expect(second.status).toBe("awaiting_approval");
  expect(calls).toHaveLength(1);

  const log = readFileSync(join(env.logDir, "call-run.jsonl"), "utf8");
  expect(log.match(/"type":"call\.placed"/g)).toHaveLength(1);
  expect(log).toContain('"type":"call.skipped"');
  expect(log.match(/"from":"reporter","to":"caller"/g)).toHaveLength(1);
  expect(log).not.toContain(TOKEN);
  expect(log).not.toContain(OWNER);
});

test("a hunt without call settings never calls, and a failing call never fails the run", { timeout: 30_000 }, async () => {
  const off = tempDir("ns-call-off-run-");
  const quiet = fakeTwilio();
  expect((await startNightShift(huntConfig(off), huntEnv(off, quiet.fetchFn, false), "no-call")).status).toBe("awaiting_approval");
  expect(quiet.calls).toHaveLength(0);
  expect(readFileSync(join(off, "logs", "no-call.jsonl"), "utf8")).not.toContain('"to":"caller"');

  const broken = tempDir("ns-call-broken-run-");
  const down = fakeTwilio(() => new Error("getaddrinfo ENOTFOUND api.twilio.com"));
  const result = await startNightShift(huntConfig(broken), huntEnv(broken, down.fetchFn), "broken-call");
  expect(result.error ?? result.status).toBe("awaiting_approval");
  expect(readFileSync(join(broken, "logs", "broken-call.jsonl"), "utf8")).toContain('"type":"call.failed"');
});

test("`nightshift call` phones about a finished hunt once, and again only with --again", { timeout: 30_000 }, async () => {
  const dir = tempDir("ns-call-now-");
  const { calls, fetchFn } = fakeTwilio();
  const env = huntEnv(dir, fetchFn, false);
  expect((await startNightShift(huntConfig(dir), env, "manual")).status).toBe("awaiting_approval");
  expect(calls).toHaveLength(0);

  const { callNow } = await import("../workflow/callNow.ts");
  const opts = { stateDir: env.stateDir, logDir: env.logDir, call: config(fetchFn) };
  const first = await callNow("manual", opts);
  expect(first).toMatchObject({ state: "placed", callSid: "CA123" });
  expect(first.briefing).toContain("found no flaky tests");
  expect(await callNow("manual", opts)).toMatchObject({ state: "skipped", reason: "already placed" });
  expect(await callNow("manual", { ...opts, again: true })).toMatchObject({ state: "placed" });
  expect(calls).toHaveLength(2);
  expect(readFileSync(join(env.logDir, "manual.jsonl"), "utf8")).toContain('"type":"call.again"');

  await expect(callNow("manual", { ...opts, call: {} })).rejects.toThrow("The Morning Call is not set up");
  await expect(callNow("nope", opts)).rejects.toThrow('"nope" is not a hunt or a shift');
});
