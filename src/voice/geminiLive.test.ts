import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { mulaw8kToPcm16kBase64, mulawDecodeSample, mulawEncodeSample, pcm24kToMulaw8kBase64 } from "./audioCodec.ts";
import { attachGeminiLiveBridge, buildGeminiSetupMessage, DEFAULT_GEMINI_LIVE_MODEL } from "./geminiLive.ts";
import type { SimpleWs } from "./wsFrame.ts";

describe("G.711 u-law / PCM audio codec", () => {
  test("round-trips u-law <-> PCM16 and resamples 8k <-> 16k / 24k cleanly", () => {
    const encoded = mulawEncodeSample(4000);
    const decoded = mulawDecodeSample(encoded);
    expect(Math.abs(decoded - 4000)).toBeLessThan(200);

    const ulaw8k = Buffer.from([encoded, encoded, encoded, encoded]).toString("base64");
    const pcm16k = Buffer.from(mulaw8kToPcm16kBase64(ulaw8k), "base64");
    expect(pcm16k.length).toBe(16); // 4 samples * 2x upsample * 2 bytes

    const pcm24k = Buffer.alloc(12); // 6 samples at 24kHz -> 2 samples at 8kHz
    for (let i = 0; i < 6; i++) pcm24k.writeInt16LE(2000, i * 2);
    const outMulaw = Buffer.from(pcm24kToMulaw8kBase64(pcm24k.toString("base64")), "base64");
    expect(outMulaw.length).toBe(2);
  });
});

describe("Gemini Live STS bridge with live Tirion & Omega tool calls", () => {
  test("builds setup message with gemini-3.8-live, AUDIO modality, and Tirion/Omega tools", () => {
    const setup = buildGeminiSetupMessage({
      model: DEFAULT_GEMINI_LIVE_MODEL,
      voiceName: "Aoede",
      briefing: "6 of 7 fixed.",
      contextJson: '{"runId":"a1-check"}',
    }) as { setup: { model: string; tools: { functionDeclarations: { name: string }[] }[] } };
    expect(setup.setup.model).toBe("models/gemini-3.8-live");
    const toolNames = setup.setup.tools[0]!.functionDeclarations.map((f) => f.name);
    expect(toolNames).toEqual(["dispatch_tirion_fix", "approve_fixes", "send_report_link"]);
  });

  test("streams audio, handles barge-in interruption, and executes dispatch_tirion_fix tool call", async () => {
    const dir = tempDir("ns-gemini-sts-");
    const log = createLogger(join(dir, "run.jsonl"));

    const twilioSent: string[] = [];
    let twilioTextCb: ((t: string) => void) | undefined;
    const twilioWs: SimpleWs = {
      sendText: (t) => twilioSent.push(t),
      close: () => {},
      onText: (fn) => { twilioTextCb = fn; },
      onClose: () => {},
    };

    const geminiSent: string[] = [];
    const listeners = new Map<string, ((ev: unknown) => void)[]>();
    const fakeGeminiWs = {
      readyState: WebSocket.OPEN,
      send: (d: string) => geminiSent.push(d),
      close: () => {},
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
    };
    const emitGemini = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };

    const dispatched: { testId: string; guidance: string }[] = [];
    attachGeminiLiveBridge({
      twilioWs,
      gemini: { apiKey: "fake-key", model: "gemini-3.8-live", voiceName: "Aoede" },
      runId: "a1-check",
      callSid: "CA" + "1".repeat(32),
      briefing: "6 of 7 fixed.",
      contextJson: "{}",
      log,
      wsFactory: () => fakeGeminiWs as unknown as WebSocket,
      tools: {
        dispatchTirionFix: async (args) => {
          dispatched.push(args);
          return "Dispatched Tirion in Omega sandbox.";
        },
        approveFixes: async () => "Approved.",
        sendReportLink: async () => "Texted link.",
      },
    });

    // 1. Open Gemini Live -> sends setup
    emitGemini("open", {});
    expect(JSON.parse(geminiSent[0]!).setup.model).toBe("models/gemini-3.8-live");

    // 2. Twilio starts stream + Gemini finishes setup -> triggers greeting
    twilioTextCb?.(JSON.stringify({ event: "start", start: { streamSid: "MZ123" } }));
    emitGemini("message", { data: JSON.stringify({ setupComplete: {} }) });
    expect(JSON.parse(geminiSent[1]!).clientContent.turnComplete).toBe(true);

    // 3. Gemini sends 24kHz audio + interruption -> Twilio receives u-law media + clear
    const pcm24k = Buffer.alloc(12).toString("base64");
    emitGemini("message", {
      data: JSON.stringify({
        serverContent: {
          interrupted: true,
          modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm24k } }] },
        },
      }),
    });
    expect(twilioSent.some((m) => JSON.parse(m).event === "clear")).toBe(true);
    expect(twilioSent.some((m) => JSON.parse(m).event === "media")).toBe(true);

    // 4. Gemini calls dispatch_tirion_fix tool -> invokes handler and sends toolResponse back
    emitGemini("message", {
      data: JSON.stringify({
        toolCall: {
          functionCalls: [
            { id: "fc1", name: "dispatch_tirion_fix", args: { testId: "jobs.test.ts", guidance: "Use a Promise waiter instead of polling" } },
          ],
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(dispatched).toEqual([{ testId: "jobs.test.ts", guidance: "Use a Promise waiter instead of polling" }]);
    expect(geminiSent.some((m) => JSON.parse(m).toolResponse?.functionResponses?.[0]?.id === "fc1")).toBe(true);
  });
});
