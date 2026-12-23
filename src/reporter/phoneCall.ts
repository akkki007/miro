/**
 * The Morning Call: phone the owner with Twilio and read the run's briefing. At most one call
 * per run, even across resumes: the attempt is recorded in run state before the request goes
 * out. The auth token and phone numbers are secrets: they are never logged, and Twilio's error
 * messages are scrubbed of them.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";
import { checkPublicUrl } from "../voice/config.ts";

export type CallFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface CallConfig {
  accountSid?: string;
  authToken?: string;
  /** The Twilio number the call comes from (E.164). */
  from?: string;
  /** The owner's phone (E.164). */
  to?: string;
  /** Twilio <Say> voice. */
  voice?: string;
  fetchFn?: CallFetchFn;
  timeoutMs?: number;
  /**
   * The voice server's public https address (NIGHTSHIFT_VOICE_PUBLIC_URL). When it answers its
   * health check, the call is two-way (Twilio asks the server what to say); otherwise the call
   * reads the one-way briefing, so a tunnel that is down never breaks the morning call.
   */
  voiceUrl?: string;
  /** Checks the voice server through the tunnel (default: GET <voiceUrl>/voice/health, 3 s). */
  healthFn?: (url: string) => Promise<boolean>;
}

export interface CallState {
  state: "dialing" | "placed" | "failed";
  at: string;
  /** "two-way": Twilio asks the voice server; "one-way": the briefing is read and the call ends. */
  mode?: "two-way" | "one-way";
  /** Twilio's id for the call (not a secret). */
  callSid?: string;
  /**
   * Secret in the webhook URL (?t=...), generated per call. Fallback proof that a request is ours when
   * Twilio sends no X-Twilio-Signature (seen on trial accounts). Never logged.
   */
  token?: string;
  status?: number;
  error?: string;
}

export type CallResult = CallState | { state: "skipped"; reason: string };

export const DEFAULT_VOICE = "Polly.Joanna";
const TWILIO_API = "https://api.twilio.com/2010-04-01";

/**
 * Reads TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM and NIGHTSHIFT_CALL_TO, plus the
 * optional NIGHTSHIFT_CALL_VOICE. Any of the four missing: the call is off (an empty config).
 */
export function callConfigFromEnv(procEnv: NodeJS.ProcessEnv): CallConfig {
  const get = (k: string) => procEnv[k]?.trim() || undefined;
  const accountSid = get("TWILIO_ACCOUNT_SID");
  const authToken = get("TWILIO_AUTH_TOKEN");
  const from = get("TWILIO_FROM");
  const to = get("NIGHTSHIFT_CALL_TO");
  if (!accountSid || !authToken || !from || !to) return {};
  let voiceUrl: string | undefined;
  try {
    const raw = get("NIGHTSHIFT_VOICE_PUBLIC_URL");
    voiceUrl = raw ? checkPublicUrl(raw) : undefined;
  } catch {
    // A malformed URL keeps the call one-way; `nightshift doctor` says what is wrong with it.
  }
  return { accountSid, authToken, from, to, voice: get("NIGHTSHIFT_CALL_VOICE") ?? DEFAULT_VOICE, ...(voiceUrl ? { voiceUrl } : {}) };
}

/** True when the voice server answers through its public address. Never throws. */
export async function voiceServerUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(8_000) });
    return res.ok && (await res.text()).trim() === "ok";
  } catch {
    return false;
  }
}

/** True when every setting the call needs is present. */
export const callEnabled = (c: CallConfig | undefined): c is CallConfig & Required<Pick<CallConfig, "accountSid" | "authToken" | "from" | "to">> =>
  Boolean(c?.accountSid && c.authToken && c.from && c.to);

/** E.164: a plus, then 8 to 15 digits, not starting with 0. */
export function checkPhoneNumber(raw: string, name: string): string {
  if (!/^\+[1-9]\d{7,14}$/.test(raw)) throw new Error(`${name} must be a phone number in E.164 format, like +919876543210`);
  return raw;
}

export function checkAccountSid(raw: string): string {
  if (!/^AC[0-9a-fA-F]{32}$/.test(raw)) throw new Error("TWILIO_ACCOUNT_SID must start with AC followed by 32 hex characters");
  return raw;
}

/** Removes every secret from a message: the token, and both phone numbers. */
export function scrubCallSecrets(msg: string, c: CallConfig): string {
  let out = msg;
  for (const [secret, label] of [
    [c.authToken, "<token>"],
    [c.to, "<owner phone>"],
    [c.from, "<twilio number>"],
  ] as const) {
    if (secret) out = out.replaceAll(secret, label);
  }
  return out;
}

/** Twilio's own reason for a rejected request, e.g. "Twilio error 21219: The number <owner phone> is unverified…". */
function twilioReason(body: string, status: number): string {
  try {
    const j = JSON.parse(body) as { code?: number; message?: string };
    if (j.message) return `Twilio error${j.code ? ` ${j.code}` : ""}: ${j.message}`;
  } catch {
    // Not JSON: fall through to the status.
  }
  return `Twilio answered HTTP ${status}`;
}

/** A basic auth header for Twilio. */
export const twilioAuth = (c: { accountSid: string; authToken: string }): string =>
  `Basic ${Buffer.from(`${c.accountSid}:${c.authToken}`).toString("base64")}`;

/**
 * Places the briefing call once per run. `statePath` records the attempt before the request is
 * sent, so a crash mid-request and a later resume never ring the phone a second time.
 */
export async function placeCallOnce(opts: {
  statePath: string;
  config: CallConfig;
  twiml: () => string;
  log: Logger;
  runId: string;
  now?: () => Date;
}): Promise<CallResult> {
  const now = opts.now ?? (() => new Date());
  const { config } = opts;
  if (!callEnabled(config)) return { state: "skipped", reason: "no call configured" };
  if (existsSync(opts.statePath)) {
    const earlier = readJson<CallState>(opts.statePath);
    opts.log.append({ type: "call.skipped", runId: opts.runId, reason: `already ${earlier.state} at ${earlier.at}` });
    return { state: "skipped", reason: `already ${earlier.state}` };
  }

  const fail = (error: string, status?: number): CallState => {
    const state: CallState = { state: "failed", at: now().toISOString(), ...(status ? { status } : {}), error: scrubCallSecrets(error, config) };
    writeJsonAtomic(opts.statePath, state);
    opts.log.append({ type: "call.failed", runId: opts.runId, ...(status ? { status } : {}), error: state.error });
    return state;
  };

  try {
    checkAccountSid(config.accountSid);
    checkPhoneNumber(config.from, "TWILIO_FROM");
    checkPhoneNumber(config.to, "NIGHTSHIFT_CALL_TO");
  } catch (err) {
    return fail((err as Error).message);
  }

  // Two-way when the voice server answers through its tunnel; else the one-way briefing.
  let answerUrl: string | undefined;
  if (config.voiceUrl) {
    if (await (config.healthFn ?? voiceServerUp)(`${config.voiceUrl}/voice/health`)) answerUrl = `${config.voiceUrl}/voice/answer`;
    else opts.log.append({ type: "call.voice_unreachable", runId: opts.runId, note: "voice server did not answer; placing the one-way call" });
  }
  const mode = answerUrl ? "two-way" : "one-way";
  const token = answerUrl ? randomBytes(24).toString("hex") : undefined;
  const body = new URLSearchParams(
    answerUrl ? { To: config.to, From: config.from, Url: `${answerUrl}?t=${token}` } : { To: config.to, From: config.from, Twiml: opts.twiml() },
  ).toString();
  writeJsonAtomic(opts.statePath, { state: "dialing", at: now().toISOString(), mode, ...(token ? { token } : {}) } satisfies CallState);
  opts.log.append({ type: "call.dialing", runId: opts.runId, mode });
  const fetchFn: CallFetchFn = config.fetchFn ?? ((u, init) => fetch(u, init));
  try {
    const res = await fetchFn(`${TWILIO_API}/Accounts/${config.accountSid}/Calls.json`, {
      method: "POST",
      headers: { authorization: twilioAuth(config), "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(config.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (!res.ok) return fail(twilioReason(text, res.status), res.status);
    let callSid: string | undefined;
    try {
      callSid = (JSON.parse(text) as { sid?: string }).sid;
    } catch {
      // Placed, but Twilio's answer could not be read: the call still went out.
    }
    const placed: CallState = { state: "placed", at: now().toISOString(), mode, status: res.status, ...(callSid ? { callSid } : {}), ...(token ? { token } : {}) };
    writeJsonAtomic(opts.statePath, placed);
    opts.log.append({ type: "call.placed", runId: opts.runId, mode, status: res.status, ...(callSid ? { callSid } : {}) });
    return placed;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
