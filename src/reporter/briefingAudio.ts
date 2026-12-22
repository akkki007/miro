/**
 * The Morning Report you can listen to: the Morning Call's briefing, spoken by a text-to-speech
 * model into reports/<run>.mp3, with the transcript beside the player. Optional
 * (NIGHTSHIFT_BRIEFING_AUDIO=1). Made once per run: a resume finds the file and reuses it. A
 * failure never fails the run; the report then has no player. The API key is never logged.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "../tools/log.ts";

export type SpeechFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer>; text: () => Promise<string> }>;

export interface BriefingAudioConfig {
  apiKey?: string;
  /** OpenAI-compatible base URL with an /audio/speech endpoint. */
  baseUrl?: string;
  model?: string;
  voice?: string;
  fetchFn?: SpeechFetchFn;
  timeoutMs?: number;
}

/** What the report shows: the transcript always, the player when the file was made. */
export interface Briefing {
  text: string;
  /** The audio file's name, next to the report's HTML (e.g. "run-1.mp3"). */
  audioFile?: string;
}

export const DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
export const DEFAULT_TTS_VOICE = "alloy";
const OPENAI_URL = "https://api.openai.com/v1";

const trimSlashes = (s: string): string => {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
};

/**
 * NIGHTSHIFT_BRIEFING_AUDIO=1 turns it on; it uses OPENAI_API_KEY. NIGHTSHIFT_TTS_BASE_URL (else
 * OPENAI_BASE_URL), NIGHTSHIFT_TTS_MODEL and NIGHTSHIFT_TTS_VOICE are optional. Off: an empty config.
 */
export function briefingAudioConfigFromEnv(procEnv: NodeJS.ProcessEnv): BriefingAudioConfig {
  const get = (k: string) => procEnv[k]?.trim() || undefined;
  const apiKey = get("OPENAI_API_KEY");
  if (get("NIGHTSHIFT_BRIEFING_AUDIO") !== "1" || !apiKey) return {};
  return {
    apiKey,
    baseUrl: trimSlashes(get("NIGHTSHIFT_TTS_BASE_URL") ?? get("OPENAI_BASE_URL") ?? OPENAI_URL),
    model: get("NIGHTSHIFT_TTS_MODEL") ?? DEFAULT_TTS_MODEL,
    voice: get("NIGHTSHIFT_TTS_VOICE") ?? DEFAULT_TTS_VOICE,
  };
}

export const briefingAudioEnabled = (c: BriefingAudioConfig | undefined): c is BriefingAudioConfig & { apiKey: string } => Boolean(c?.apiKey);

/** The provider's own reason for a rejected request, without the key. */
function speechError(body: string, status: number, key: string): string {
  let reason = `text-to-speech answered HTTP ${status}`;
  try {
    const message = (JSON.parse(body) as { error?: { message?: string } }).error?.message;
    if (message) reason = `${reason}: ${message}`;
  } catch {
    // Not JSON: the status says enough.
  }
  return reason.replaceAll(key, "<key>");
}

export type BriefingAudioResult = { state: "made" | "reused"; bytes?: number } | { state: "skipped"; reason: string } | { state: "failed"; error: string };

/** Speaks `text` into `audioPath`, unless that file exists already. Never throws. */
export async function writeBriefingAudioOnce(opts: {
  audioPath: string;
  text: string;
  config: BriefingAudioConfig;
  log: Logger;
  runId: string;
}): Promise<BriefingAudioResult> {
  const { config, log, runId } = opts;
  if (!briefingAudioEnabled(config)) return { state: "skipped", reason: "briefing audio is off" };
  if (existsSync(opts.audioPath)) {
    log.append({ type: "briefing.audio.reused", runId });
    return { state: "reused" };
  }
  const fetchFn: SpeechFetchFn = config.fetchFn ?? ((u, init) => fetch(u, init));
  const fail = (error: string): BriefingAudioResult => {
    const clean = error.replaceAll(config.apiKey, "<key>");
    log.append({ type: "briefing.audio.failed", runId, error: clean });
    return { state: "failed", error: clean };
  };
  try {
    const res = await fetchFn(`${config.baseUrl ?? OPENAI_URL}/audio/speech`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: config.model ?? DEFAULT_TTS_MODEL, voice: config.voice ?? DEFAULT_TTS_VOICE, input: opts.text, response_format: "mp3" }),
      signal: AbortSignal.timeout(config.timeoutMs ?? 60_000),
    });
    if (!res.ok) return fail(speechError(await res.text(), res.status, config.apiKey));
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) return fail("text-to-speech returned no audio");
    // Write to a temporary file first, so a crash never leaves a half file that a resume would reuse.
    mkdirSync(dirname(opts.audioPath), { recursive: true });
    const tmp = `${opts.audioPath}.tmp`;
    writeFileSync(tmp, audio);
    renameSync(tmp, opts.audioPath);
    log.append({ type: "briefing.audio.made", runId, bytes: audio.length, model: config.model ?? DEFAULT_TTS_MODEL, characters: opts.text.length });
    return { state: "made", bytes: audio.length };
  } catch (err) {
    rmSync(`${opts.audioPath}.tmp`, { force: true });
    return fail(err instanceof Error ? err.message : String(err));
  }
}
