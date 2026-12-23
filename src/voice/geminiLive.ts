/**
 * Speech-to-Speech (STS) Morning Call bridge:
 * Connects Twilio Media Streams (8 kHz u-law WebSocket) directly to the Gemini Live API
 * (`gemini-3.8-live` by default) for natural, interruptible spoken conversations, with live
 * tool calls into Tirion (isolated Omega sandbox fix + read-only review), Omega human approval,
 * and SMS report delivery.
 */
import type { Logger } from "../tools/log.ts";
import { mulaw8kToPcm16kBase64, pcm24kToMulaw8kBase64 } from "./audioCodec.ts";
import type { SimpleWs } from "./wsFrame.ts";

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.8-live";
const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export interface GeminiLiveConfig {
  apiKey: string;
  model?: string;
  /** Gemini Live voice preset (e.g. Aoede, Kore, Puck, Charon, Fenrir). */
  voiceName?: string;
}

export interface LiveToolHandlers {
  /** Hands a flaky test + spoken owner guidance to Tirion inside an isolated Omega sandbox. */
  dispatchTirionFix: (args: { testId: string; guidance: string }) => Promise<string>;
  /** Approves the waiting Omega run after verifying the owner's spoken PIN. */
  approveFixes: (args: { pin: string }) => Promise<string>;
  /** Texts the Morning Report link via Twilio SMS. */
  sendReportLink: () => Promise<string>;
}

export interface GeminiLiveSessionOptions {
  twilioWs: SimpleWs;
  gemini: GeminiLiveConfig;
  runId: string;
  callSid: string;
  briefing: string;
  contextJson: string;
  tools: LiveToolHandlers;
  log: Logger;
  /** Test hook: overrides the outbound WebSocket constructor. */
  wsFactory?: (url: string) => WebSocket;
}

/** Tool declarations exposed to Gemini Live during the Morning Call. */
export const GEMINI_LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "dispatch_tirion_fix",
        description:
          "Dispatch Sonar's Tirion coding agent inside an isolated Omega sandbox to fix a flaky test using the owner's spoken guidance, then gate-check and verify it.",
        parameters: {
          type: "OBJECT",
          properties: {
            testId: { type: "STRING", description: "Exact test id or short name (e.g. jobs.test.ts) to fix." },
            guidance: { type: "STRING", description: "The owner's spoken engineering guidance for Tirion." },
          },
          required: ["testId", "guidance"],
        },
      },
      {
        name: "approve_fixes",
        description: "Approve last night's verified fixes through the Omega human-approval gate. Always ask the owner for their PIN first.",
        parameters: {
          type: "OBJECT",
          properties: {
            pin: { type: "STRING", description: "The owner's spoken 4-to-8 digit approval PIN." },
          },
          required: ["pin"],
        },
      },
      {
        name: "send_report_link",
        description: "Text the Morning Report web link to the owner's phone via SMS.",
        parameters: { type: "OBJECT", properties: {} },
      },
    ],
  },
];

export function geminiLiveConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GeminiLiveConfig | undefined {
  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
  if (!apiKey) return undefined;
  return {
    apiKey,
    model: env.NIGHTSHIFT_GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL,
    voiceName: env.NIGHTSHIFT_GEMINI_VOICE?.trim() || "Aoede",
  };
}

/** Builds the initial Gemini Live BidiGenerateContent `setup` message. */
export function buildGeminiSetupMessage(opts: {
  model: string;
  voiceName: string;
  briefing: string;
  contextJson: string;
}): Record<string, unknown> {
  const modelName = opts.model.startsWith("models/") ? opts.model : `models/${opts.model}`;
  return {
    setup: {
      model: modelName,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voiceName } },
        },
      },
      systemInstruction: {
        parts: [
          {
            text: [
              "You are Miro, a warm, sharp senior engineering teammate calling the owner in the morning to brief them on last night's automated flaky-test shift.",
              "Speak naturally and conversationally — never like a robotic menu. Keep answers concise (2–4 sentences unless asked for detail).",
              "Start immediately by greeting the owner and summarizing last night's briefing clearly.",
              "Answer every question strictly from the run facts below. Never invent results or claim anything was auto-merged.",
              "If the owner asks you to fix a remaining test with specific guidance, call dispatch_tirion_fix so Tirion runs inside an isolated Omega sandbox.",
              "If the owner asks to approve the fixes, ask for their PIN first, then call approve_fixes.",
              "If they want the report link, call send_report_link.",
              `\nMorning briefing summary:\n${opts.briefing}`,
              `\nRun facts (JSON):\n${opts.contextJson}`,
            ].join("\n"),
          },
        ],
      },
      tools: GEMINI_LIVE_TOOLS,
    },
  };
}

interface TwilioStreamMsg {
  event: string;
  streamSid?: string;
  start?: { streamSid?: string; callSid?: string };
  media?: { payload?: string };
}

interface GeminiServerMsg {
  setupComplete?: unknown;
  serverContent?: {
    interrupted?: boolean;
    modelTurn?: {
      parts?: { inlineData?: { mimeType?: string; data?: string }; text?: string }[];
    };
  };
  toolCall?: {
    functionCalls?: { id: string; name: string; args?: Record<string, unknown> }[];
  };
}

/**
 * Bridges a live Twilio Media Stream WebSocket to a Gemini Live STS WebSocket.
 */
export function attachGeminiLiveBridge(opts: GeminiLiveSessionOptions): void {
  const model = opts.gemini.model ?? DEFAULT_GEMINI_LIVE_MODEL;
  const voiceName = opts.gemini.voiceName ?? "Aoede";
  const wsUrl = `${GEMINI_LIVE_ENDPOINT}?key=${encodeURIComponent(opts.gemini.apiKey)}`;
  const geminiWs = (opts.wsFactory ?? ((u) => new WebSocket(u)))(wsUrl);

  let streamSid = "";
  let geminiReady = false;
  let greetingSent = false;
  let closed = false;

  const sendGemini = (payload: Record<string, unknown>) => {
    if (closed || geminiWs.readyState !== WebSocket.OPEN) return;
    geminiWs.send(JSON.stringify(payload));
  };

  const maybeStartGreeting = () => {
    if (greetingSent || !geminiReady || !streamSid) return;
    greetingSent = true;
    sendGemini({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "The owner just picked up the phone. Greet them warmly and deliver last night's briefing now." }] }],
        turnComplete: true,
      },
    });
  };

  geminiWs.addEventListener("open", () => {
    opts.log.append({ type: "voice.sts_connected", runId: opts.runId, callSid: opts.callSid, model, voiceName });
    sendGemini(buildGeminiSetupMessage({ model, voiceName, briefing: opts.briefing, contextJson: opts.contextJson }));
  });

  geminiWs.addEventListener("message", async (ev) => {
    try {
      const raw =
        typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof Blob
            ? await ev.data.text()
            : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
      const msg = JSON.parse(raw) as GeminiServerMsg;

      if (msg.setupComplete && !geminiReady) {
        geminiReady = true;
        maybeStartGreeting();
        return;
      }

      if (msg.serverContent?.interrupted && streamSid) {
        opts.twilioWs.sendText(JSON.stringify({ event: "clear", streamSid }));
      }

      const parts = msg.serverContent?.modelTurn?.parts ?? [];
      for (const part of parts) {
        const b64 = part.inlineData?.data;
        if (b64 && streamSid) {
          const mulaw = pcm24kToMulaw8kBase64(b64);
          if (mulaw) {
            opts.twilioWs.sendText(JSON.stringify({ event: "media", streamSid, media: { payload: mulaw } }));
          }
        }
      }

      const calls = msg.toolCall?.functionCalls ?? [];
      if (calls.length > 0) {
        const responses = [];
        for (const fc of calls) {
          let resultText: string;
          try {
            if (fc.name === "dispatch_tirion_fix") {
              resultText = await opts.tools.dispatchTirionFix({
                testId: String(fc.args?.testId ?? ""),
                guidance: String(fc.args?.guidance ?? ""),
              });
            } else if (fc.name === "approve_fixes") {
              resultText = await opts.tools.approveFixes({ pin: String(fc.args?.pin ?? "") });
            } else if (fc.name === "send_report_link") {
              resultText = await opts.tools.sendReportLink();
            } else {
              resultText = `Unknown tool: ${fc.name}`;
            }
          } catch (err) {
            resultText = err instanceof Error ? err.message : String(err);
          }
          opts.log.append({ type: "voice.sts_tool", runId: opts.runId, callSid: opts.callSid, tool: fc.name });
          responses.push({ id: fc.id, name: fc.name, response: { result: resultText } });
        }
        sendGemini({ toolResponse: { functionResponses: responses } });
      }
    } catch (err) {
      opts.log.append({
        type: "voice.sts_error",
        runId: opts.runId,
        callSid: opts.callSid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  geminiWs.addEventListener("close", () => {
    closed = true;
    opts.twilioWs.close();
  });

  opts.twilioWs.onText((text) => {
    try {
      const msg = JSON.parse(text) as TwilioStreamMsg;
      if (msg.event === "start") {
        streamSid = msg.start?.streamSid ?? msg.streamSid ?? "";
        opts.log.append({ type: "voice.stream_started", runId: opts.runId, callSid: opts.callSid, streamSid });
        maybeStartGreeting();
      } else if (msg.event === "media" && msg.media?.payload && geminiReady) {
        const pcm16k = mulaw8kToPcm16kBase64(msg.media.payload);
        if (pcm16k) {
          sendGemini({ realtimeInput: { mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: pcm16k }] } });
        }
      } else if (msg.event === "stop") {
        closed = true;
        geminiWs.close();
      }
    } catch {
      // Ignore malformed frames.
    }
  });

  opts.twilioWs.onClose(() => {
    closed = true;
    if (geminiWs.readyState === WebSocket.OPEN || geminiWs.readyState === WebSocket.CONNECTING) {
      geminiWs.close();
    }
  });
}
