// Usage: npm run voice   (node src/voice/main.ts)
// Starts the voice server for the two-way Morning Call on 127.0.0.1 (NIGHTSHIFT_VOICE_PORT, default 4175).
// Expose it with a tunnel (cloudflared tunnel --url http://127.0.0.1:4175) and put the https address in
// NIGHTSHIFT_VOICE_PUBLIC_URL. Only /voice/* is served, and only to requests Twilio signed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createEnvModelProvider } from "../agents/provider.ts";
import { callConfigFromEnv, callEnabled } from "../reporter/phoneCall.ts";
import { alertConfigFromEnv } from "../reporter/webhook.ts";
import { agentAnswerFn, type AnswerFn } from "./answer.ts";
import { voiceConfigFromEnv } from "./config.ts";
import { geminiLiveConfigFromEnv } from "./geminiLive.ts";
import { createVoiceServer } from "./server.ts";

function start(): void {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const call = callConfigFromEnv(process.env);
  const voice = voiceConfigFromEnv(process.env);
  const missing = [
    ...(callEnabled(call) ? [] : ["TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, NIGHTSHIFT_CALL_TO"]),
    ...(voice.publicUrl ? [] : ["NIGHTSHIFT_VOICE_PUBLIC_URL (the tunnel's https address)"]),
  ];
  if (missing.length || !voice.publicUrl) throw new Error(`The voice server needs: ${missing.join("; ")}. See docs/Morning-Call-Setup.md`);

  let answer: AnswerFn | undefined;
  try {
    answer = agentAnswerFn(createEnvModelProvider("reviewer", process.env));
  } catch (err) {
    console.warn(`Questions (key 3) are off: ${err instanceof Error ? err.message : String(err)}`);
  }
  const geminiLive = geminiLiveConfigFromEnv(process.env);
  const server = createVoiceServer({
    stateDir: resolve(".nightshift"),
    logDir: resolve("runs"),
    reportsDir: resolve("reports"),
    call,
    voice: { ...voice, publicUrl: voice.publicUrl },
    ...(answer ? { answer } : {}),
    ...(geminiLive ? { geminiLive } : {}),
    reportLink: alertConfigFromEnv(process.env).reportLink,
  });
  server.listen(voice.port, "127.0.0.1", () => {
    console.log(`Voice server on http://127.0.0.1:${voice.port}, reached by Twilio at ${voice.publicUrl}`);
    console.log(`Check the tunnel: ${voice.publicUrl}/voice/health should say "ok".`);
    console.log(
      geminiLive
        ? `Speech-to-Speech (STS): ON (${geminiLive.model}, voice ${geminiLive.voiceName}) with live Tirion + Omega sandbox tool calls.`
        : `Mode: classic TTS. Set GEMINI_API_KEY in .env to enable Gemini Live Speech-to-Speech.`,
    );
    console.log(`Approve by phone: ${voice.pin ? "on (key 9, PIN set)" : "off (set NIGHTSHIFT_CALL_PIN)"}. Questions: ${answer ? "on (key 3)" : "off"}.`);
    console.log("Leave this running while the call happens. Ctrl+C stops it.");
  });
}

try {
  start();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
