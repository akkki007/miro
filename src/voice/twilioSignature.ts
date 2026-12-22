/**
 * Twilio signs every webhook request: HMAC-SHA1, keyed with the account's auth token, over the full
 * URL Twilio called followed by each POST parameter (sorted by name) as name then value, base64.
 * The voice server answers only requests whose X-Twilio-Signature matches, so nobody else can
 * drive a call (or approve fixes) by posting to the public URL.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/** Constant-time check of a request's X-Twilio-Signature header. */
export function validTwilioSignature(authToken: string, url: string, params: Record<string, string>, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
