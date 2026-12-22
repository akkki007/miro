import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { describe, expect, test } from "vitest";
import type { RunTestsFn } from "../runner/batch.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { pipelinePaths, resumeNightShift, startNightShift } from "../workflow/nightshift.ts";
import { briefingAudioConfigFromEnv, writeBriefingAudioOnce, type SpeechFetchFn } from "./briefingAudio.ts";
import { listenHtml } from "./reportTheme.ts";

const KEY = "sk-secret-speech-key";
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x04]);

/** A fake text-to-speech API: records each request, answers with a few bytes of "audio". */
function fakeSpeech(respond: () => { ok: boolean; status: number; body?: string } | Error = () => ({ ok: true, status: 200 })) {
  const requests: { url: string; auth: string; body: Record<string, unknown> }[] = [];
  const fetchFn: SpeechFetchFn = async (url, init) => {
    requests.push({ url, auth: init.headers.authorization ?? "", body: JSON.parse(init.body) as Record<string, unknown> });
    const r = respond();
    if (r instanceof Error) throw r;
    return { ok: r.ok, status: r.status, arrayBuffer: async () => MP3.buffer.slice(0), text: async () => r.body ?? "" };
  };
  return { requests, fetchFn };
}

const config = (fetchFn: SpeechFetchFn) => ({ apiKey: KEY, baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", voice: "alloy", fetchFn });

describe("briefing audio settings", () => {
  test("off unless NIGHTSHIFT_BRIEFING_AUDIO=1 and an OpenAI key are set", () => {
    expect(briefingAudioConfigFromEnv({ OPENAI_API_KEY: KEY })).toEqual({});
    expect(briefingAudioConfigFromEnv({ NIGHTSHIFT_BRIEFING_AUDIO: "1" })).toEqual({});
    expect(briefingAudioConfigFromEnv({ NIGHTSHIFT_BRIEFING_AUDIO: "1", OPENAI_API_KEY: KEY })).toEqual({ apiKey: KEY, baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", voice: "alloy" });
    expect(
      briefingAudioConfigFromEnv({ NIGHTSHIFT_BRIEFING_AUDIO: "1", OPENAI_API_KEY: KEY, OPENAI_BASE_URL: "https://proxy.example/v1//", NIGHTSHIFT_TTS_MODEL: "tts-1", NIGHTSHIFT_TTS_VOICE: "coral" }),
    ).toEqual({ apiKey: KEY, baseUrl: "https://proxy.example/v1", model: "tts-1", voice: "coral" });
  });
});

describe("writing the audio", () => {
  test("speaks the text once; a second run reuses the file", async () => {
    const dir = tempDir("ns-audio-");
    const log = createLogger(join(dir, "log.jsonl"));
    const audioPath = join(dir, "reports", "r1.mp3");
    const { requests, fetchFn } = fakeSpeech();

    expect(await writeBriefingAudioOnce({ audioPath, text: "Good morning.", config: config(fetchFn), log, runId: "r1" })).toEqual({ state: "made", bytes: 4 });
    expect(await writeBriefingAudioOnce({ audioPath, text: "Good morning.", config: config(fetchFn), log, runId: "r1" })).toEqual({ state: "reused" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      url: "https://api.openai.com/v1/audio/speech",
      auth: `Bearer ${KEY}`,
      body: { model: "gpt-4o-mini-tts", voice: "alloy", input: "Good morning.", response_format: "mp3" },
    });
    expect([...readFileSync(audioPath)]).toEqual([...MP3]);
    expect(existsSync(`${audioPath}.tmp`)).toBe(false);
  });

  test("a failure leaves no file and never logs the key", async () => {
    const dir = tempDir("ns-audio-fail-");
    const logPath = join(dir, "log.jsonl");
    const log = createLogger(logPath);
    const audioPath = join(dir, "r1.mp3");

    const rejected = fakeSpeech(() => ({ ok: false, status: 401, body: JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }) }));
    expect(await writeBriefingAudioOnce({ audioPath, text: "x", config: config(rejected.fetchFn), log, runId: "r1" })).toEqual({
      state: "failed",
      error: "text-to-speech answered HTTP 401: Incorrect API key provided: <key>",
    });
    const down = fakeSpeech(() => new Error(`fetch failed ${KEY}`));
    expect(await writeBriefingAudioOnce({ audioPath, text: "x", config: config(down.fetchFn), log, runId: "r1" })).toMatchObject({ state: "failed", error: "fetch failed <key>" });
    expect(existsSync(audioPath)).toBe(false);
    expect(readFileSync(logPath, "utf8")).not.toContain(KEY);
    expect(await writeBriefingAudioOnce({ audioPath, text: "x", config: {}, log, runId: "r1" })).toEqual({ state: "skipped", reason: "briefing audio is off" });
  });
});

describe("the player in the report", () => {
  test("shows a local player and the escaped transcript, and nothing without audio", () => {
    const html = listenHtml({ text: `Good morning. The <b> & "c" test needs you.`, audioFile: "run 1.mp3" });
    expect(html).toContain('<audio controls preload="none" src="run%201.mp3"></audio>');
    expect(html).toContain("<summary>Read the transcript</summary><p>Good morning. The &lt;b&gt; &amp; &quot;c&quot; test needs you.</p>");
    expect(html).toContain("about 5 seconds");
    expect(listenHtml({ text: "x" })).toBe("");
  });
});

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

test("a hunt speaks its briefing once, and the Morning Report plays it", { timeout: 30_000 }, async () => {
  const dir = tempDir("ns-audio-run-");
  const { requests, fetchFn } = fakeSpeech();
  const env = {
    stateDir: join(dir, "state"),
    logDir: join(dir, "logs"),
    reportsDir: join(dir, "reports"),
    runTestsFn: healthy,
    fixerBackend: "omega" as const,
    detectiveProvider: unused,
    fixerProvider: unused,
    reviewerProvider: unused,
    briefingAudio: config(fetchFn),
  };
  const huntConfig = { repoDir: dir, runner: "vitest" as const, reruns: 2, batchSize: 1, verifyRuns: 2, maxFixAttempts: 1, budgetUsd: 1, testTimeoutMs: 10_000 };

  expect((await startNightShift(huntConfig, env, "listen")).status).toBe("awaiting_approval");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body.input).toContain("Good morning. This is Miro with your night shift report.");
  const html = () => readFileSync(join(env.reportsDir, "listen.html"), "utf8");
  expect(existsSync(join(env.reportsDir, "listen.mp3"))).toBe(true);
  expect(html()).toContain('<audio controls preload="none" src="listen.mp3"></audio>');
  expect(html()).toContain("found no flaky tests");

  // A resume that re-runs every step reuses the audio instead of paying for it again.
  rmSync(pipelinePaths(env.stateDir, "listen").pipelineCheckpoint);
  expect((await resumeNightShift("listen", env)).status).toBe("awaiting_approval");
  expect(requests).toHaveLength(1);
  expect(html()).toContain('src="listen.mp3"');

  // A report whose audio file went missing drops the player instead of linking to nothing.
  rmSync(join(env.reportsDir, "listen.mp3"));
  writeFileSync(join(pipelinePaths(env.stateDir, "listen").dir, "briefing.json"), JSON.stringify({ text: "old", audioFile: "listen.mp3" }));
  rmSync(pipelinePaths(env.stateDir, "listen").pipelineCheckpoint);
  const offEnv = { ...env, briefingAudio: {} };
  expect((await resumeNightShift("listen", offEnv)).status).toBe("awaiting_approval");
  expect(html()).not.toContain("<audio");
});
