import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { OWNER, SID, TOKEN, TWILIO_NUMBER, fakeTwilio } from "../reporter/testHelpers.ts";
import { tempDir } from "../runner/testHelpers.ts";
import { createLogger } from "../tools/log.ts";
import { NOT_IN_LOG, TOO_SLOW, answerQuestion, runContext, speakable } from "./answer.ts";
import { DEFAULT_VOICE_PORT, checkPin, checkPublicUrl, voiceConfigFromEnv } from "./config.ts";
import { sendReportLinkOnce } from "./sms.ts";
import { twilioSignature, validTwilioSignature } from "./twilioSignature.ts";

describe("Twilio signature", () => {
  // The example from Twilio's "Webhooks security" docs.
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };

  test("matches Twilio's documented signature", () => {
    expect(twilioSignature("12345", url, params)).toBe("0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
  });

  test("accepts only the exact URL, params and token", () => {
    const sig = twilioSignature("12345", url, params);
    expect(validTwilioSignature("12345", url, params, sig)).toBe(true);
    expect(validTwilioSignature("12345", url, { ...params, Digits: "9" }, sig)).toBe(false);
    expect(validTwilioSignature("12345", `${url}&x=1`, params, sig)).toBe(false);
    expect(validTwilioSignature("other", url, params, sig)).toBe(false);
    expect(validTwilioSignature("12345", url, params, undefined)).toBe(false);
    expect(validTwilioSignature("12345", url, params, "short")).toBe(false);
  });
});

describe("voice settings", () => {
  test("all optional, with the default port", () => {
    expect(voiceConfigFromEnv({})).toEqual({ port: DEFAULT_VOICE_PORT });
    expect(voiceConfigFromEnv({ NIGHTSHIFT_VOICE_PUBLIC_URL: " https://abc.trycloudflare.com/ ", NIGHTSHIFT_CALL_PIN: "4321", NIGHTSHIFT_VOICE_PORT: "5000" })).toEqual({
      publicUrl: "https://abc.trycloudflare.com",
      pin: "4321",
      port: 5000,
    });
  });

  test("the public URL is an https origin only", () => {
    expect(() => checkPublicUrl("http://abc.trycloudflare.com")).toThrow("https");
    expect(() => checkPublicUrl("https://abc.trycloudflare.com/voice")).toThrow("just the tunnel's address");
    expect(() => checkPublicUrl("https://u:p@abc.trycloudflare.com")).toThrow("just the tunnel's address");
    expect(() => checkPublicUrl("not a url")).toThrow("not a valid URL");
  });

  test("the PIN is 4 to 8 digits and the port a port", () => {
    expect(checkPin("12345678")).toBe("12345678");
    for (const bad of ["123", "123456789", "12a4", "12 34"]) expect(() => checkPin(bad)).toThrow("4 to 8 digits");
    expect(() => voiceConfigFromEnv({ NIGHTSHIFT_VOICE_PORT: "99999" })).toThrow("port");
  });
});

describe("texting the report link", () => {
  const config = { accountSid: SID, authToken: TOKEN, from: TWILIO_NUMBER, to: OWNER };
  const setup = () => {
    const dir = tempDir("ns-sms-");
    const logPath = join(dir, "run.jsonl");
    return { statePath: join(dir, "sms.json"), log: createLogger(logPath), logText: () => readFileSync(logPath, "utf8") };
  };

  test("sends once per run, recorded before Twilio is asked", async () => {
    const { statePath, log, logText } = setup();
    let recordedFirst = false;
    const twilio = fakeTwilio(() => {
      recordedFirst = existsSync(statePath);
      return { ok: true, status: 201, body: JSON.stringify({ sid: "SM1" }) };
    });
    const opts = { statePath, config: { ...config, fetchFn: twilio.fetchFn }, link: "https://r.example/night.html", log, runId: "night" };
    expect(await sendReportLinkOnce(opts)).toMatchObject({ state: "sent", messageSid: "SM1" });
    expect(recordedFirst).toBe(true);
    expect(twilio.calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(Object.fromEntries(twilio.calls[0]!.form)).toEqual({ To: OWNER, From: TWILIO_NUMBER, Body: "Miro Morning Report for night: https://r.example/night.html" });

    expect(await sendReportLinkOnce(opts)).toEqual({ state: "skipped", reason: "already sent" });
    expect(twilio.calls).toHaveLength(1);
    expect(logText()).not.toContain(OWNER);
    expect(logText()).not.toContain(TOKEN);
  });

  test("a Twilio error is recorded without the token, and never sent twice", async () => {
    const { statePath, log } = setup();
    const twilio = fakeTwilio(() => ({ ok: false, status: 400, body: JSON.stringify({ code: 21608, message: `unverified number, token ${TOKEN}` }) }));
    const opts = { statePath, config: { ...config, fetchFn: twilio.fetchFn }, link: "https://r.example/x.html", log, runId: "x" };
    const first = await sendReportLinkOnce(opts);
    expect(first).toMatchObject({ state: "failed", error: expect.stringContaining("Twilio error 21608") });
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    expect(await sendReportLinkOnce(opts)).toEqual({ state: "skipped", reason: "already failed" });
    expect(twilio.calls).toHaveLength(1);
  });

  test("off without Twilio settings", async () => {
    const { statePath, log } = setup();
    expect(await sendReportLinkOnce({ statePath, config: {}, link: "https://r.example/x.html", log, runId: "x" })).toEqual({ state: "skipped", reason: "Twilio is not set up" });
    expect(existsSync(statePath)).toBe(false);
  });
});

describe("answering a question", () => {
  test("speakable drops markdown, code and links, and stays short", () => {
    expect(speakable("**The cart test** failed because of `Date.now()`. See https://x.example/pr/4")).toBe(
      "The cart test failed because of Date.now(). See the link in the report",
    );
    expect(speakable("```ts\ncode\n```")).toBe(NOT_IN_LOG);
    const long = `${"The fix waits for the server. ".repeat(30)}`;
    expect(speakable(long).length).toBeLessThanOrEqual(500);
    expect(speakable(long).endsWith(".")).toBe(true);
  });

  test("answers, times out, or says sorry; never throws", async () => {
    expect(await answerQuestion(async (q, ctx) => `You asked ${q} about ${ctx}`, "why", "night")).toEqual({ text: "You asked why about night", outcome: "answered" });
    expect(await answerQuestion(() => new Promise(() => {}), "why", "", 20)).toEqual({ text: TOO_SLOW, outcome: "timeout" });
    expect(await answerQuestion(async () => { throw new Error("model down"); }, "why", "")).toMatchObject({ outcome: "error", error: "model down", text: expect.stringContaining("Sorry") });
  });

  test("the context of an unknown run is just its id", () => {
    const dir = tempDir("ns-ctx-");
    const ctx = JSON.parse(runContext(join(dir, "state"), join(dir, "logs"), "nope")) as Record<string, unknown>;
    expect(ctx).toMatchObject({ runId: "nope", kind: "hunt", diagnosesWritten: 0 });
  });
});
