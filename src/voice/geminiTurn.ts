/**
 * Sub-second (~350-600ms) Gemini Flash-Lite conversational turn for the two-way Morning Call,
 * with full pre-loaded run context, multi-model HTTP 429 failover, instant zero-API farewell,
 * and live Tirion + Omega tool calls.
 */
import type { Logger } from "../tools/log.ts";
import { GEMINI_LIVE_TOOLS, type LiveToolHandlers } from "./geminiLive.ts";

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
  fetchFn?: typeof fetch;
}): Promise<ConversationalTurnResult> {
  // Instant (<1ms) zero-API farewell when the caller says "No, that's all", "Thanks, bye", etc.
  if (CLEAR_FAREWELL.test(opts.userSpoken.trim())) {
    opts.log.append({ type: "voice.sts_tool", runId: opts.runId, callSid: opts.callSid, tool: "end_call" });
    return { reply: "Alright, have a great day!", endCall: true };
  }

  const fetchImpl = opts.fetchFn ?? fetch;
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
      const res = await fetchImpl(url, {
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

/** Wraps raw 16-bit mono little-endian PCM bytes in a standard RIFF WAV header. */
export function pcmToWav(pcm: Buffer, sampleRate = 8_000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
