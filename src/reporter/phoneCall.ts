/**
 * The Morning Call: phone the owner with Twilio and read the run's briefing. At most one call
 * per run, even across resumes: the attempt is recorded in run state before the request goes
 * out. The auth token and phone numbers are secrets: they are never logged, and Twilio's error
 * messages are scrubbed of them.
 */
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";
import { checkPublicUrl } from "../voice/config.ts";

export interface RemoteCallPayload {
  shortBrief?: string;
  briefing: string;
  contextJson: string;
}

export interface RegisteredRemoteCall extends RemoteCallPayload {
  runId: string;
  callSid: string;
  token: string;
  to?: string;
}

/** HMAC-SHA256 signature proving a `/voice/register` request comes from someone with `TWILIO_AUTH_TOKEN`. */
export const signCallRegistration = (authToken: string, rawBody: string): string =>
  `sha256=${createHmac("sha256", authToken).update(rawBody).digest("hex")}`;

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
  /** Checks the voice server through the tunnel (default: GET <voiceUrl>/voice/health, 8 s). */
  healthFn?: (url: string) => Promise<boolean>;
  /** Optional hook for registering a two-way call's run context on a remote voice server. */
  registerFn?: CallFetchFn;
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

const EARLIER_CALL: Record<CallState["state"], string> = {
  dialing: "already dialing",
  placed: "already placed",
  failed: "already failed",
};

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

/** One or more comma-separated E.164 phone numbers (e.g. "+918459550071,+919960114113"). */
export function parsePhoneList(raw: string, name: string): string[] {
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`${name} must be a phone number in E.164 format, like +919876543210`);
  return parts.map((p) => checkPhoneNumber(p, name));
}

export function checkAccountSid(raw: string): string {
  if (!/^AC[0-9a-fA-F]{32}$/.test(raw)) throw new Error("TWILIO_ACCOUNT_SID must start with AC followed by 32 hex characters");
  return raw;
}

/** Removes every secret from a message: the token, and all phone numbers. */
export function scrubCallSecrets(msg: string, c: CallConfig): string {
  let out = msg;
  const phones = c.to ? c.to.split(",").map((p) => p.trim()).filter(Boolean) : [];
  for (const [secret, label] of [
    [c.authToken, "<token>"],
    [c.to, "<owner phone>"],
    ...phones.map((p) => [p, "<owner phone>"] as const),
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
  /** Optional run context synced to a remote voice server so teammates can receive two-way calls from their own laptops. */
  remotePayload?: () => RemoteCallPayload;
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
    // Fixed words, never text from the file: it also holds the call's secret token.
    return { state: "skipped", reason: EARLIER_CALL[earlier.state] ?? "already called" };
  }

  const fail = (error: string, status?: number): CallState => {
    const state: CallState = { state: "failed", at: now().toISOString(), ...(status ? { status } : {}), error: scrubCallSecrets(error, config) };
    writeJsonAtomic(opts.statePath, state);
    opts.log.append({ type: "call.failed", runId: opts.runId, ...(status ? { status } : {}), error: state.error });
    return state;
  };

  let recipients: string[];
  try {
    checkAccountSid(config.accountSid);
    checkPhoneNumber(config.from, "TWILIO_FROM");
    recipients = parsePhoneList(config.to, "NIGHTSHIFT_CALL_TO");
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
  const primaryToken = answerUrl ? randomBytes(24).toString("hex") : undefined;
  writeJsonAtomic(opts.statePath, { state: "dialing", at: now().toISOString(), mode, ...(primaryToken ? { token: primaryToken } : {}) } satisfies CallState);
  opts.log.append({ type: "call.dialing", runId: opts.runId, mode });
  const fetchFn: CallFetchFn = config.fetchFn ?? ((u, init) => fetch(u, init));
  const registerFn: CallFetchFn | undefined = config.registerFn ?? (config.fetchFn ? undefined : (u, init) => fetch(u, init));
  let payloadCache: RemoteCallPayload | undefined;
  const getPayload = (): RemoteCallPayload | undefined => {
    if (!opts.remotePayload) return undefined;
    if (!payloadCache) {
      try { payloadCache = opts.remotePayload(); } catch { return undefined; }
    }
    return payloadCache;
  };

  try {
    let firstPlaced: CallState | undefined;
    let lastErr: { msg: string; status?: number } | undefined;

    for (let idx = 0; idx < recipients.length; idx++) {
      const to = recipients[idx]!;
      const token = idx === 0 ? primaryToken : answerUrl ? randomBytes(24).toString("hex") : undefined;
      const body = new URLSearchParams(
        answerUrl ? { To: to, From: config.from, Url: `${answerUrl}?t=${token}` } : { To: to, From: config.from, Twiml: opts.twiml() },
      ).toString();
      const res = await fetchFn(`${TWILIO_API}/Accounts/${config.accountSid}/Calls.json`, {
        method: "POST",
        headers: { authorization: twilioAuth(config), "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(config.timeoutMs ?? 10_000),
      });
      const text = await res.text();
      if (!res.ok) {
        lastErr = { msg: twilioReason(text, res.status), status: res.status };
        if (recipients.length === 1) return fail(lastErr.msg, lastErr.status);
        opts.log.append({ type: "call.recipient_failed", runId: opts.runId, status: res.status, error: scrubCallSecrets(lastErr.msg, config) });
        continue;
      }
      let callSid: string | undefined;
      try {
        callSid = (JSON.parse(text) as { sid?: string }).sid;
      } catch {
        // Placed, but Twilio's answer could not be read: the call still went out.
      }
      const placed: CallState = { state: "placed", at: now().toISOString(), mode, status: res.status, ...(callSid ? { callSid } : {}), ...(token ? { token } : {}) };
      if (!firstPlaced) {
        firstPlaced = placed;
        writeJsonAtomic(opts.statePath, placed);
      } else if (callSid) {
        writeJsonAtomic(join(dirname(opts.statePath), `call-${callSid}.json`), placed);
      }
      opts.log.append({ type: "call.placed", runId: opts.runId, mode, status: res.status, ...(callSid ? { callSid } : {}) });

      // Sync run context to the remote voice server (e.g. AWS) so a call placed from any teammate's laptop works two-way without a local tunnel.
      if (answerUrl && config.voiceUrl && registerFn && callSid && token) {
        const extra = getPayload();
        const regBody = JSON.stringify({
          runId: opts.runId,
          callSid,
          token,
          to,
          briefing: extra?.briefing ?? "",
          contextJson: extra?.contextJson ?? "{}",
          ...(extra?.shortBrief ? { shortBrief: extra.shortBrief } : {}),
        } satisfies RegisteredRemoteCall);
        try {
          await registerFn(`${config.voiceUrl}/voice/register`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-nightshift-signature": signCallRegistration(config.authToken, regBody),
            },
            body: regBody,
            signal: AbortSignal.timeout(5_000),
          });
        } catch {
          // Best-effort sync: if the voice server IS local, local call.json files already authorize the call.
        }
      }
    }

    if (firstPlaced) return firstPlaced;
    return fail(lastErr?.msg ?? "No recipients could be called", lastErr?.status);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
