/**
 * Turn-based Gemini Live (`gemini-3.8-live`) audio generator for Twilio Trial compatibility:
 * Uses the exact same Gemini Live native audio model (`Aoede`) and live Tirion/Omega tool calls,
 * collects the model's 24 kHz PCM16 audio turn, and wraps it in a standard 44-byte WAV header
 * so Twilio `<Gather input="speech"><Play>...</Play></Gather>` plays warm native Gemini audio
 * with barge-in interruption — even on Twilio Trial accounts where `<Connect><Stream>` is blocked.
 */
import type { Logger } from "../tools/log.ts";
import { buildGeminiSetupMessage, DEFAULT_GEMINI_LIVE_MODEL, GEMINI_LIVE_TOOLS, type GeminiLiveConfig, type LiveToolHandlers } from "./geminiLive.ts";

const GEMINI_REST_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

interface GeminiRestResponse {
  candidates?: {
    content?: {
      parts?: { text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }[];
    };
  }[];
}

const CONVERSATIONAL_TOOLS = [
  {
    functionDeclarations: [
      ...GEMINI_LIVE_TOOLS[0]!.functionDeclarations,
      {
        name: "end_call",
        description:
          "End the phone call politely. Call this ONLY when the caller explicitly asks to end the call or says goodbye, bye, that's all, nothing else, or hang up.",
        parameters: {
          type: "OBJECT",
          properties: {
            farewell: { type: "STRING", description: "Short, warm farewell sentence (e.g. 'Alright, have a great day!')." },
          },
        },
      },
    ],
  },
];

export interface ConversationalTurnResult {
  reply: string;
  endCall: boolean;
}

/**
 * Sub-second (~350-600ms) Gemini 2.5 Flash-Lite conversational turn with full pre-loaded run context
 * and live Tirion + Omega tool calls:
 * - Uses `gemini-2.5-flash-lite` (~350ms TTFT on us-east-1, 5x faster than `gemini-2.5-flash`)
 * - Full run context pre-loaded (up to 24 KB — all flaky tests, root causes, fixes, Gatekeeper blocks)
 * - In-memory per-call conversation history
 * - Single LLM roundtrip (tool results return their own natural spoken confirmation immediately)
 * - Only ends the call when the user explicitly asks (`end_call` tool)
 * - Hard 2.8s abort budget so Twilio's 5s `<Gather>` webhook timeout can NEVER be exceeded
 */
const CLEAR_FAREWELL =
  /^(?:no[,.\s]+)?(?:nope[,.\s]+)?(?:ok(?:ay)?[,.\s]+)?(?:awesome[,.\s]+|great[,.\s]+|thanks?(?:\s+you)?[,.\s]+)*(?:that'?s\s+all|thats\s+all|nothing\s+else|i'?m\s+good|all\s+good|bye(?:\s+bye)?|good\s*bye|end\s+(?:the\s+)?call|hang\s+up)(?:[\s,.!]+(?:that'?s\s+all|thats\s+all|thanks?(?:\s+you)?|bye|good\s*bye))*[.!?\s]*$/i;

const FALLBACK_MODELS = ["gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash"] as const;

export async function runGeminiConversationalTurn(opts: {
  apiKey: string;
  runId: string;
  callSid: string;
  briefing: string;
  contextJson: string;
  userSpoken: string;
  history?: { role: "user" | "model"; text: string }[];
  tools: LiveToolHandlers;
  log: Logger;
  model?: string;
}): Promise<ConversationalTurnResult> {
  // Instant (<1ms) zero-API farewell when the caller says "No, that's all", "Thanks, bye", etc.
  if (CLEAR_FAREWELL.test(opts.userSpoken.trim())) {
    opts.log.append({ type: "voice.sts_tool", runId: opts.runId, callSid: opts.callSid, tool: "end_call" });
    return { reply: "Alright, have a great day!", endCall: true };
  }

  const models = opts.model ? [opts.model, ...FALLBACK_MODELS.filter((m) => m !== opts.model)] : [...FALLBACK_MODELS];
  const fullContext = opts.contextJson.length > 24_000 ? `${opts.contextJson.slice(0, 24_000)}…` : opts.contextJson;
  const systemText = [
    "You are Miro, a warm, sharp senior engineering teammate on a live phone call about last night's flaky-test shift.",
    "The caller's text comes from phone speech recognition so expect minor homophones (e.g. 'exact tissue' = 'exact issue', 'D kar' = 'the cart', 'murder' = 'merge', 'fix all off Din' = 'fix all of them'). Infer intent generously.",
    "You have the FULL night shift context pre-loaded below: every flaky test, its failure rate, root cause, how Miro fixed it, what the Gatekeeper blocked, and why any test was left unfixed.",
    "Keep replies crisp, conversational, and fast to listen to: 1-2 short spoken sentences (20-40 words; up to 60 words ONLY if asked to list every single issue). Name tests plainly (e.g. 'the cart test', 'the jobs test'). No markdown, no bullets, no URLs, no code.",
    "NEVER say goodbye, 'have a good day', or 'have a great day' unless calling end_call. Only call end_call when the caller explicitly says bye, goodbye, that's all, nothing else, or hang up.",
    "Never auto-merge: if the caller asks to merge or approve, ask for their 4-digit PIN first. Call dispatch_tirion_fix if they ask to fix a test; call approve_fixes once they give a PIN; call send_report_link if they want the report link.",
    `Run Summary: ${opts.briefing}`,
    `Full Run Context (JSON): ${fullContext}`,
  ].join("\n");

  const prior = (opts.history ?? []).slice(-8).map((h) => ({ role: h.role, parts: [{ text: h.text }] }));
  const contents: Record<string, unknown>[] = [...prior, { role: "user", parts: [{ text: opts.userSpoken }] }];
  const deadlineMs = Date.now() + 2_800;

  try {
    let data: GeminiRestResponse | undefined;
    let lastErr: Error | undefined;
    for (const model of models) {
      const remaining = deadlineMs - Date.now();
      if (remaining < 250) break;
      const url = `${GEMINI_REST_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents,
          tools: CONVERSATIONAL_TOOLS,
          generationConfig: {
            maxOutputTokens: 150,
            ...(model.startsWith("gemini-2.5") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          },
        }),
        signal: AbortSignal.timeout(remaining),
      });
      if (res.ok) {
        data = (await res.json()) as GeminiRestResponse;
        break;
      }
      lastErr = new Error(`Gemini ${model} HTTP ${res.status}`);
      // Retry next Flash-Lite bucket immediately on rate limit (429) or transient 5xx; fail fast on 400/401/403.
      if (res.status !== 429 && res.status < 500) throw lastErr;
    }
    if (!data) throw lastErr ?? new Error("Gemini turn deadline exhausted");
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const fnCall = parts.map((p) => p.functionCall).find((f): f is { name: string; args?: Record<string, unknown> } => Boolean(f));

    if (fnCall) {
      if (fnCall.name === "end_call") {
        opts.log.append({ type: "voice.sts_tool", runId: opts.runId, callSid: opts.callSid, tool: "end_call" });
        const farewell = String(fnCall.args?.farewell ?? "").trim() || "Alright, have a great day!";
        return { reply: farewell, endCall: true };
      }
      let resultText: string;
      try {
        if (fnCall.name === "dispatch_tirion_fix") {
          resultText = await opts.tools.dispatchTirionFix({
            testId: String(fnCall.args?.testId ?? "jobs.test.ts"),
            guidance: String(fnCall.args?.guidance ?? opts.userSpoken),
          });
        } else if (fnCall.name === "approve_fixes") {
          resultText = await opts.tools.approveFixes({ pin: String(fnCall.args?.pin ?? "") });
        } else if (fnCall.name === "send_report_link") {
          resultText = await opts.tools.sendReportLink();
        } else {
          resultText = "Done. What else would you like to check?";
        }
      } catch (err) {
        resultText = err instanceof Error ? err.message : "That action hit an error. Check the Miro app.";
      }
      opts.log.append({ type: "voice.sts_tool", runId: opts.runId, callSid: opts.callSid, tool: fnCall.name });
      // Return tool confirmation directly (no second LLM call -> zero timeout risk!).
      return { reply: resultText, endCall: false };
    }

    const reply = parts
      .map((p) => p.text ?? "")
      .join(" ")
      .replace(/[`*_#>|[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return { reply: reply || "Got it. What else would you like to know about last night's run?", endCall: false };
  } catch (err) {
    opts.log.append({
      type: "voice.sts_error",
      runId: opts.runId,
      callSid: opts.callSid,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      reply: "Sorry, I had a quick hiccup. Could you ask that again?",
      endCall: false,
    };
  }
}

const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Downsamples 24 kHz mono PCM16-LE to 8 kHz (3:1 box average) so Twilio downloads WAV clips 3x faster. */
function downsample24kTo8kPcm(pcm24k: Buffer): Buffer {
  const samples24 = Math.floor(pcm24k.length / 2);
  const samples8 = Math.floor(samples24 / 3);
  const out = Buffer.allocUnsafe(samples8 * 2);
  for (let i = 0; i < samples8; i++) {
    const base = i * 6;
    const avg = Math.round((pcm24k.readInt16LE(base) + pcm24k.readInt16LE(base + 2) + pcm24k.readInt16LE(base + 4)) / 3);
    out.writeInt16LE(avg, i * 2);
  }
  return out;
}

/** Wraps raw 16-bit mono little-endian PCM bytes in a standard RIFF WAV header. */
export function pcmToWav(pcm: Buffer, sampleRate = 8_000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

interface GeminiTurnMsg {
  setupComplete?: unknown;
  serverContent?: {
    turnComplete?: boolean;
    modelTurn?: {
      parts?: { inlineData?: { data?: string } }[];
    };
  };
  toolCall?: {
    functionCalls?: { id: string; name: string; args?: Record<string, unknown> }[];
  };
}

/**
 * Runs one conversational turn against Gemini 3.8 Live (including any tool calls to Tirion/Omega)
 * and returns a playable WAV Buffer of Gemini's native `Aoede` voice response.
 */
export function generateGeminiVoiceTurn(opts: {
  gemini: GeminiLiveConfig;
  runId: string;
  callSid: string;
  briefing: string;
  contextJson: string;
  userPrompt: string;
  tools: LiveToolHandlers;
  log: Logger;
  timeoutMs?: number;
}): Promise<Buffer> {
  const model = opts.gemini.model ?? DEFAULT_GEMINI_LIVE_MODEL;
  const voiceName = opts.gemini.voiceName ?? "Aoede";
  const wsUrl = `${GEMINI_LIVE_ENDPOINT}?key=${encodeURIComponent(opts.gemini.apiKey)}`;

  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    const pcmChunks: Buffer[] = [];
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      try { ws.close(); } catch {}
      if (err) rejectPromise(err);
      else resolvePromise(pcmToWav(downsample24kTo8kPcm(Buffer.concat(pcmChunks)), 8_000));
    };

    const timer = setTimeout(() => {
      if (pcmChunks.length > 0) finish();
      else finish(new Error("Gemini Live voice turn timed out"));
    }, opts.timeoutMs ?? 10_000);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(buildGeminiSetupMessage({ model, voiceName, briefing: opts.briefing, contextJson: opts.contextJson })));
    });

    ws.addEventListener("message", async (ev) => {
      try {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Blob
              ? await ev.data.text()
              : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const msg = JSON.parse(raw) as GeminiTurnMsg;

        if (msg.setupComplete) {
          ws.send(
            JSON.stringify({
              clientContent: {
                turns: [{ role: "user", parts: [{ text: opts.userPrompt }] }],
                turnComplete: true,
              },
            }),
          );
          return;
        }

        const parts = msg.serverContent?.modelTurn?.parts ?? [];
        for (const p of parts) {
          if (p.inlineData?.data) {
            pcmChunks.push(Buffer.from(p.inlineData.data, "base64"));
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => finish(), 900);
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
          ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
          return;
        }

        if (msg.serverContent?.turnComplete && pcmChunks.length > 0) {
          finish();
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("error", () => finish(new Error("Gemini Live WebSocket error")));
    ws.addEventListener("close", () => {
      if (!settled) {
        if (pcmChunks.length > 0) finish();
        else finish(new Error("Gemini Live WebSocket closed before audio completed"));
      }
    });
  });
}
