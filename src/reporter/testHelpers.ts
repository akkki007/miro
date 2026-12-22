/** Test doubles for the Morning Call: a fake Twilio and fixed, fake credentials. */
import type { CallFetchFn } from "./phoneCall.ts";

export const SID = `AC${"a".repeat(32)}`;
export const TOKEN = "super-secret-auth-token";
export const OWNER = "+919876543210";
export const TWILIO_NUMBER = "+15005550006";

type Reply = { ok: boolean; status: number; body: string } | Error;

/** A fake Twilio: records each create-call request. */
export function fakeTwilio(respond: (n: number) => Reply = () => ({ ok: true, status: 201, body: JSON.stringify({ sid: "CA123" }) })) {
  const calls: { url: string; auth: string; form: URLSearchParams }[] = [];
  const fetchFn: CallFetchFn = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization ?? "", form: new URLSearchParams(init.body) });
    const r = respond(calls.length);
    if (r instanceof Error) throw r;
    return { ok: r.ok, status: r.status, text: async () => r.body };
  };
  return { calls, fetchFn };
}
