/**
 * Key 2 on the Morning Call: text the owner the report link, at most once per run. The attempt is
 * recorded in sms.json before Twilio is asked to send, like the call itself.
 */
import { existsSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";
import { callEnabled, scrubCallSecrets, twilioAuth, type CallConfig, type CallFetchFn } from "../reporter/phoneCall.ts";

export interface SmsState {
  state: "sending" | "sent" | "failed";
  at: string;
  messageSid?: string;
  error?: string;
}

export type SmsResult = SmsState | { state: "skipped"; reason: string };

export async function sendReportLinkOnce(opts: {
  statePath: string;
  config: CallConfig;
  link: string;
  log: Logger;
  runId: string;
  now?: () => Date;
}): Promise<SmsResult> {
  const now = opts.now ?? (() => new Date());
  const { config } = opts;
  if (!callEnabled(config)) return { state: "skipped", reason: "Twilio is not set up" };
  if (existsSync(opts.statePath)) {
    const earlier = readJson<SmsState>(opts.statePath);
    opts.log.append({ type: "sms.skipped", runId: opts.runId, reason: `already ${earlier.state}` });
    return { state: "skipped", reason: `already ${earlier.state}` };
  }
  writeJsonAtomic(opts.statePath, { state: "sending", at: now().toISOString() } satisfies SmsState);
  const fetchFn: CallFetchFn = config.fetchFn ?? ((u, init) => fetch(u, init));
  let result: SmsState;
  try {
    const res = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`, {
      method: "POST",
      headers: { authorization: twilioAuth(config), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: config.to, From: config.from, Body: `Miro Morning Report for ${opts.runId}: ${opts.link}` }).toString(),
      signal: AbortSignal.timeout(config.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (res.ok) {
      const sid = (() => {
        try {
          return (JSON.parse(text) as { sid?: string }).sid;
        } catch {
          return undefined;
        }
      })();
      result = { state: "sent", at: now().toISOString(), ...(sid ? { messageSid: sid } : {}) };
    } else {
      let reason = `Twilio answered HTTP ${res.status}`;
      try {
        const j = JSON.parse(text) as { code?: number; message?: string };
        if (j.message) reason = `Twilio error${j.code ? ` ${j.code}` : ""}: ${j.message}`;
      } catch {
        // Not JSON.
      }
      result = { state: "failed", at: now().toISOString(), error: scrubCallSecrets(reason, config) };
    }
  } catch (err) {
    result = { state: "failed", at: now().toISOString(), error: scrubCallSecrets(err instanceof Error ? err.message : String(err), config) };
  }
  writeJsonAtomic(opts.statePath, result);
  opts.log.append({ type: result.state === "sent" ? "sms.sent" : "sms.failed", runId: opts.runId, ...(result.error ? { error: result.error } : {}) });
  return result;
}
