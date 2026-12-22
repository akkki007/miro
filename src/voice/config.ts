/**
 * Settings for the two-way Morning Call (the voice server). All optional: without
 * NIGHTSHIFT_VOICE_PUBLIC_URL the call stays one-way (Level 1), and without NIGHTSHIFT_CALL_PIN
 * approving by phone is off.
 */

export interface VoiceConfig {
  /** The https URL Twilio reaches the voice server at (a cloudflared or ngrok tunnel), no trailing slash. */
  publicUrl?: string;
  /** 4 to 8 digits; needed to approve fixes by phone. */
  pin?: string;
  /** Local port of the voice server (default 4175). */
  port: number;
}

export const DEFAULT_VOICE_PORT = 4175;

const trimSlashes = (s: string): string => {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
};

/** Accepts only an https origin (a tunnel URL), with no path, query or credentials. */
export function checkPublicUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NIGHTSHIFT_VOICE_PUBLIC_URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("NIGHTSHIFT_VOICE_PUBLIC_URL must use https (Twilio needs it; a cloudflared or ngrok tunnel gives one)");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("NIGHTSHIFT_VOICE_PUBLIC_URL must be just the tunnel's address, like https://abc.trycloudflare.com");
  }
  return trimSlashes(url.origin);
}

export function checkPin(raw: string): string {
  if (!/^\d{4,8}$/.test(raw)) throw new Error("NIGHTSHIFT_CALL_PIN must be 4 to 8 digits");
  return raw;
}

/** Reads NIGHTSHIFT_VOICE_PUBLIC_URL, NIGHTSHIFT_CALL_PIN and NIGHTSHIFT_VOICE_PORT. Throws on a malformed value. */
export function voiceConfigFromEnv(procEnv: NodeJS.ProcessEnv): VoiceConfig {
  const get = (k: string) => procEnv[k]?.trim() || undefined;
  const publicUrl = get("NIGHTSHIFT_VOICE_PUBLIC_URL");
  const pin = get("NIGHTSHIFT_CALL_PIN");
  const portRaw = get("NIGHTSHIFT_VOICE_PORT");
  const port = portRaw === undefined ? DEFAULT_VOICE_PORT : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("NIGHTSHIFT_VOICE_PORT must be a port number");
  return {
    port,
    ...(publicUrl ? { publicUrl: checkPublicUrl(publicUrl) } : {}),
    ...(pin ? { pin: checkPin(pin) } : {}),
  };
}
