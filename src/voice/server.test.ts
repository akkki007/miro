import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { OWNER, SID, TOKEN, TWILIO_NUMBER, fakeTwilio } from "../reporter/testHelpers.ts";
import { pipelinePaths, type ApproveOutcome, type NightShiftEnv } from "../workflow/nightshift.ts";
import { waitingHunt } from "../workflow/testHelpers.ts";
import { createVoiceServer, type VoiceServerOptions } from "./server.ts";
import { twilioSignature } from "./twilioSignature.ts";

const PUBLIC = "https://voice.example";
const PIN = "4321";
let sidCounter = 0;
/** A fresh, well-formed CallSid (CA + 32 hex) for each call, so call sessions don't mix. */
const newSid = () => `CA${(++sidCounter).toString(16).padStart(32, "0")}`;

const servers: ReturnType<typeof createVoiceServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** Records that Miro placed this call for this run, as placeCallOnce does. */
function placed(env: NightShiftEnv, runId: string, callSid: string, token?: string): void {
  const dir = pipelinePaths(env.stateDir, runId).dir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `call-${callSid}.json`), JSON.stringify({ state: "placed", at: "2026-12-23T07:00:00Z", mode: "two-way", callSid, ...(token ? { token } : {}) }));
}

async function voice(env: NightShiftEnv, overrides: Partial<VoiceServerOptions> = {}) {
  const twilio = fakeTwilio(() => ({ ok: true, status: 201, body: JSON.stringify({ sid: "SM1" }) }));
  const server = createVoiceServer({
    stateDir: env.stateDir,
    logDir: env.logDir,
    reportsDir: env.reportsDir,
    call: { accountSid: SID, authToken: TOKEN, from: TWILIO_NUMBER, to: OWNER, fetchFn: twilio.fetchFn },
    voice: { publicUrl: PUBLIC, pin: PIN, port: 0 },
    now: () => new Date("2026-12-23T07:04:00Z"),
    ...overrides,
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Posts like Twilio: form-encoded, signed over the public URL. */
  const post = async (path: string, form: Record<string, string>, opts: { token?: string; signedPath?: string; signature?: string | null } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    const signature = opts.signature === undefined ? twilioSignature(opts.token ?? TOKEN, `${PUBLIC}${opts.signedPath ?? path}`, form) : opts.signature;
    if (signature !== null) headers["x-twilio-signature"] = signature;
    const res = await fetch(`${base}${path}`, { method: "POST", headers, body: new URLSearchParams(form).toString() });
    // Read apostrophes as Twilio speaks them; everything else stays as sent.
    return { status: res.status, body: (await res.text()).replaceAll("&apos;", "'") };
  };
  /** Starts a call on `runId` and returns a function that presses keys / says things on it. */
  const call = (runId: string, token?: string) => {
    const CallSid = newSid();
    placed(env, runId, CallSid, token);
    return { CallSid, send: (path: string, extra: Record<string, string> = {}) => post(path, { CallSid, AccountSid: SID, ...extra }) };
  };
  return { base, post, call, twilio };
}

const logOf = (env: NightShiftEnv, runId: string) => readFileSync(join(env.logDir, `${runId}.jsonl`), "utf8");

describe("voice server", () => {
  let env: NightShiftEnv;
  beforeAll(async () => {
    ({ env } = await waitingHunt("ns-voice-", "night"));
  }, 30_000);

  test("health answers unsigned; everything else needs a Twilio form post", async () => {
    const { base, post } = await voice(env);
    expect(await (await fetch(`${base}/voice/health`)).text()).toBe("ok");
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/voice/answer`)).status).toBe(404);
    const json = await fetch(`${base}/voice/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(json.status).toBe(415);
    expect((await post("/voice/answer", { CallSid: newSid(), Big: "x".repeat(20_000) })).status).toBe(413);
  });

  test("prewarm refuses a run id that could leave the log folder", async () => {
    const { base } = await voice(env, { geminiLive: { apiKey: "invalid-key-for-test", model: "gemini-3.8-live" } });
    for (const runId of ["", "../escaped", "a/b"]) {
      const res = await fetch(`${base}/voice/prewarm?runId=${encodeURIComponent(runId)}`, { method: "POST" });
      expect(res.status).toBe(400);
    }
    expect(existsSync(join(env.logDir, "..", "escaped.jsonl"))).toBe(false);
  });

  test("refuses requests Twilio did not sign, and calls Miro did not place", async () => {
    const { post, call } = await voice(env);
    const { CallSid } = call("night");
    expect((await post("/voice/answer", { CallSid }, { signature: null })).status).toBe(403);
    expect((await post("/voice/answer", { CallSid }, { token: "wrong-token" })).status).toBe(403);
    expect((await post("/voice/answer", { CallSid }, { signedPath: "/voice/menu" })).status).toBe(403);
    expect(await post("/voice/answer", { CallSid: newSid() })).toEqual({ status: 403, body: "Unknown call" });
    expect(await post("/voice/answer", { CallSid: "CA123" })).toEqual({ status: 403, body: "Unknown call" });
    expect((await post("/voice/answer", { CallSid })).status).toBe(200);
  });

  test("a request with no signature header at all is accepted only with this call's URL secret", async () => {
    const SECRET = "ab".repeat(24);
    const { post, call } = await voice(env);
    const { CallSid } = call("night", SECRET);
    const noSig = { signature: null } as const;
    // Right secret, no signature: accepted, and the follow-up URLs carry the secret on.
    const ok = await post(`/voice/answer?t=${SECRET}`, { CallSid }, noSig);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain(`action="${PUBLIC}/voice/menu?t=${SECRET}"`);
    expect(ok.body).not.toMatch(new RegExp(`${PUBLIC}/voice/[a-z]+(?!\\?t=)["<]`));
    const menu = await post(`/voice/menu?t=${SECRET}`, { CallSid, Digits: "1" }, noSig);
    expect(menu.status).toBe(200);
    expect(menu.body).toContain(`<Redirect method="POST">${PUBLIC}/voice/answer?t=${SECRET}</Redirect>`);
    expect(logOf(env, "night")).not.toContain(SECRET);
    // No secret, wrong secret, a secret of the wrong length, and another call's secret: all refused.
    expect((await post("/voice/answer", { CallSid }, noSig)).status).toBe(403);
    expect((await post(`/voice/answer?t=${"cd".repeat(24)}`, { CallSid }, noSig)).status).toBe(403);
    expect((await post("/voice/answer?t=ab", { CallSid }, noSig)).status).toBe(403);
    const other = call("night", "ef".repeat(24));
    expect((await post(`/voice/answer?t=${SECRET}`, { CallSid: other.CallSid }, noSig)).status).toBe(403);
    // A call placed without a secret (one-way, or an old call) cannot be opened by guessing an empty one.
    const old = call("night");
    expect((await post("/voice/answer?t=", { CallSid: old.CallSid }, noSig)).status).toBe(403);
    // The secret never rescues a request that carries a wrong signature.
    expect((await post(`/voice/answer?t=${SECRET}`, { CallSid }, { signature: "bogus" })).status).toBe(403);
    // Secret right but the call is unknown to Miro.
    expect((await post(`/voice/answer?t=${SECRET}`, { CallSid: newSid() }, noSig)).status).toBe(403);
    // A valid signature still works without any secret.
    expect((await post("/voice/answer", { CallSid })).status).toBe(200);
  });

  test("answers with the briefing and the keypad menu", async () => {
    const { call } = await voice(env);
    const { send, CallSid } = call("night");
    const { status, body } = await send("/voice/answer");
    expect(status).toBe(200);
    expect(body).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?><Response><Pause length="1"\/><Say voice="Polly.Joanna">Good morning/);
    expect(body).toContain(`<Gather input="dtmf" numDigits="1" timeout="7" action="${PUBLIC}/voice/menu" method="POST">`);
    expect(body).toContain("Press 1 to hear the briefing again. Press 2 to get the report link by text. Press 3 to ask me a question. Press 9 to approve the run.");
    expect(body).toContain("<Hangup/>");
    expect(logOf(env, "night")).toContain(`"type":"voice.answered","runId":"night","callSid":"${CallSid}"`);
  });

  test("key 9 is offered only with a PIN set", async () => {
    const { call } = await voice(env, { voice: { publicUrl: PUBLIC, port: 0 } });
    const { send } = call("night");
    expect((await send("/voice/answer")).body).not.toContain("Press 9");
    expect((await send("/voice/menu", { Digits: "9" })).body).toContain("Approving by phone is turned off.");
  });

  test("key 1 repeats, an unknown key asks again, and silence repeats the menu", async () => {
    const { call } = await voice(env);
    const { send } = call("night");
    expect((await send("/voice/menu", { Digits: "1" })).body).toContain(`<Redirect method="POST">${PUBLIC}/voice/answer</Redirect>`);
    expect((await send("/voice/menu", { Digits: "7" })).body).toContain("Sorry, I didn't get that.");
    expect((await send("/voice/menu")).body).toContain("Press 1 to hear the briefing again.");
  });

  test("key 2 texts the report link once, and only an https link", async () => {
    const noLink = await voice(env);
    expect((await noLink.call("night").send("/voice/menu", { Digits: "2" })).body).toContain("There's no public link to the report yet.");
    expect(noLink.twilio.calls).toHaveLength(0);

    const linked = await voice(env, { reportLink: (runId) => `https://reports.example/${runId}.html` });
    const { send } = linked.call("night");
    expect((await send("/voice/menu", { Digits: "2" })).body).toContain("I've texted you the link to the report.");
    expect((await send("/voice/menu", { Digits: "2" })).body).toContain("I already texted you the link.");
    expect(linked.twilio.calls).toHaveLength(1);
    expect(linked.twilio.calls[0]!.form.get("Body")).toBe("Miro Morning Report for night: https://reports.example/night.html");
    expect(logOf(env, "night")).not.toContain(OWNER);
  });

  test("key 3 asks a question, answered from this run's files, up to the limit", async () => {
    const asked: { q: string; ctx: string }[] = [];
    const { call } = await voice(env, {
      maxQuestions: 2,
      answer: async (q, ctx) => {
        asked.push({ q, ctx });
        return "**No** flaky tests were found last night.";
      },
    });
    const { send, CallSid } = call("night");
    const listen = (await send("/voice/menu", { Digits: "3" })).body;
    expect(listen).toContain(`<Gather input="speech" language="en-IN" speechTimeout="auto" timeout="6" action="${PUBLIC}/voice/ask" method="POST">`);
    expect(listen).toContain("Ask me anything about last night.");

    const first = (await send("/voice/ask", { SpeechResult: "What broke?" })).body;
    expect(first).toContain("No flaky tests were found last night.");
    expect(first).toContain("Anything else?");
    expect(asked[0]!.q).toBe("What broke?");
    expect(JSON.parse(asked[0]!.ctx)).toMatchObject({ runId: "night", kind: "hunt", suiteReruns: expect.any(Number) });

    expect((await send("/voice/ask", { SpeechResult: "" })).body).toContain("I didn't catch that.");
    await send("/voice/ask", { SpeechResult: "And the cost?" });
    expect((await send("/voice/ask", { SpeechResult: "One more?" })).body).toContain("That's all the questions I can take on one call.");
    expect(asked).toHaveLength(2);
    const session = JSON.parse(readFileSync(join(pipelinePaths(env.stateDir, "night").dir, "voice", `${CallSid}.json`), "utf8"));
    expect(session).toMatchObject({ questions: 2 });
    const log = logOf(env, "night");
    expect(log).toContain('"type":"voice.question","runId":"night"');
    expect(log).toContain('"type":"voice.question_limit"');
  });

  test("key 3 says questions are off without a model", async () => {
    const { call } = await voice(env);
    const { send } = call("night");
    expect((await send("/voice/menu", { Digits: "3" })).body).toContain("Questions are turned off on this call.");
    expect((await send("/voice/ask", { SpeechResult: "hi" })).body).toContain(`<Redirect method="POST">${PUBLIC}/voice/menu</Redirect>`);
  });

  test("three wrong PINs lock approval for the call, and no PIN is ever logged", async () => {
    let approvals = 0;
    const { call } = await voice(env, {
      approve: async () => {
        approvals++;
        throw new Error("should not approve");
      },
    });
    const { send } = call("night");
    expect((await send("/voice/menu", { Digits: "9" })).body).toContain(`<Gather input="dtmf" numDigits="4" timeout="7" action="${PUBLIC}/voice/pin" method="POST">`);
    expect((await send("/voice/pin", { Digits: "1111" })).body).toContain("Wrong PIN. Try again.");
    expect((await send("/voice/pin", { Digits: "2222" })).body).toContain("Wrong PIN. Try again.");
    expect((await send("/voice/pin", { Digits: "3333" })).body).toContain("Approval is now locked for this call.");
    // Locked: even the right PIN does nothing now.
    expect((await send("/voice/pin", { Digits: PIN })).body).not.toContain("Press 1 to approve");
    expect((await send("/voice/menu", { Digits: "9" })).body).toContain("Approval is locked for this call after three wrong PINs.");
    // Skipping the PIN step does nothing either.
    expect((await send("/voice/confirm", { Digits: "1" })).body).not.toContain("Done.");
    expect(approvals).toBe(0);
    const log = logOf(env, "night");
    expect(log).toContain('"type":"voice.pin_locked"');
    for (const digits of ["1111", "2222", "3333", PIN]) expect(log).not.toContain(digits);

    // A new call starts unlocked.
    expect((await call("night").send("/voice/pin", { Digits: PIN })).body).toContain("Press 1 to approve the run. Press 2 to cancel.");
  });

  test("the right PIN then 2 cancels; nothing is approved", async () => {
    let approvals = 0;
    const { call } = await voice(env, { approve: async () => ((approvals++, {}) as ApproveOutcome) });
    const { send } = call("night");
    await send("/voice/pin", { Digits: PIN });
    expect((await send("/voice/confirm", { Digits: "2" })).body).toContain("Cancelled. Nothing was approved.");
    expect(approvals).toBe(0);
    expect(existsSync(join(pipelinePaths(env.stateDir, "night").dir, "approval.json"))).toBe(false);
  });

  test("a slow approval keeps going after the call says goodbye", async () => {
    let finish: (r: ApproveOutcome) => void = () => {};
    const { call } = await voice(env, { approveWaitMs: 20, approve: () => new Promise((r) => (finish = r)) });
    const { send, CallSid } = call("night");
    await send("/voice/pin", { Digits: PIN });
    const body = (await send("/voice/confirm", { Digits: "1" })).body;
    expect(body).toContain("I'm approving the fixes now. It will show in the report in a minute.");
    expect(body).toContain("<Hangup/>");
    finish({ runId: "night", status: "succeeded" } as ApproveOutcome);
    await new Promise((r) => setTimeout(r, 50));
    expect(logOf(env, "night")).toContain(`"type":"voice.approve_finished","runId":"night","callSid":"${CallSid}","status":"succeeded"`);
  });

  test("a failing approval is said out loud, not hung up on", async () => {
    const { call } = await voice(env, { approve: async () => { throw new Error("lock held"); } });
    const { send } = call("night");
    await send("/voice/pin", { Digits: PIN });
    expect((await send("/voice/confirm", { Digits: "1" })).body).toContain("Sorry, I couldn't approve the fixes. Please approve them in the Miro app.");
    expect(logOf(env, "night")).toContain('"type":"voice.approve_failed","runId":"night"');
  });

  test("an overnight shift can't be approved by phone", async () => {
    const dir = pipelinePaths(env.stateDir, "shift-1").dir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "shift.json"), "{}");
    const { call } = await voice(env);
    const { send } = call("shift-1");
    expect((await send("/voice/menu", { Digits: "9" })).body).toContain("This was an overnight shift.");
    // Its briefing can't be built from this stub: the call still says something.
    expect((await send("/voice/answer")).body).toContain("<Say");
  });
});

test("approving by phone answers the real Omega gate once, and the report says so", { timeout: 30_000 }, async () => {
  const { env } = await waitingHunt("ns-voice-approve-", "dawn");
  const { call } = await voice(env);
  const { send } = call("dawn");
  expect((await send("/voice/menu", { Digits: "9" })).body).toContain("enter your 4 digit PIN");
  expect((await send("/voice/pin", { Digits: PIN })).body).toContain("Press 1 to approve the run.");
  const done = (await send("/voice/confirm", { Digits: "1" })).body;
  expect(done).toContain("Done. The run is approved. Nothing was merged; that's up to you in GitHub.");

  const record = JSON.parse(readFileSync(join(pipelinePaths(env.stateDir, "dawn").dir, "approval.json"), "utf8"));
  expect(record).toMatchObject({ decision: "approved", by: "the owner", via: "phone", state: "done" });
  expect(readFileSync(join(env.reportsDir, "dawn.html"), "utf8")).toContain("Approved by the owner by phone at 07:04 UTC.");

  // The menu no longer offers 9, and pressing it says who decided.
  const again = call("dawn");
  expect((await again.send("/voice/answer")).body).not.toContain("Press 9");
  expect((await again.send("/voice/menu", { Digits: "9" })).body).toContain("This run was already decided. Approved by the owner by phone at 07:04 UTC.");
});

describe("voice server connection robustness (the mid-call \"could not reach the server\" error)", () => {
  let env: NightShiftEnv;
  beforeAll(async () => {
    ({ env } = await waitingHunt("ns-voice-robust-", "night"));
  }, 30_000);

  test("never lets a socket outlive the 5 s Node default, and closes each TwiML response", async () => {
    const { base, call } = await voice(env);
    const server = servers.at(-1)!;
    // Node's 5 s default races with Twilio/tunnel connection reuse: the cause of the mid-call error.
    expect(server.keepAliveTimeout).toBeGreaterThanOrEqual(60_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    const { CallSid } = call("night");
    const form = { CallSid, AccountSid: SID };
    const sig = twilioSignature(TOKEN, `${PUBLIC}/voice/answer`, form);
    const res = await fetch(`${base}/voice/answer`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig },
      body: new URLSearchParams(form).toString(),
    });
    expect(res.headers.get("connection")).toBe("close");
    expect(res.headers.get("content-type")).toContain("text/xml");
  });

  test("a failing Gemini turn keeps the call alive with a spoken retry instead of hanging up", async () => {
    const { call } = await voice(env, { geminiLive: { apiKey: "invalid-key-for-test", model: "gemini-3.8-live" } });
    const { send } = call("night");
    const turn = await send("/voice/sts-turn", { SpeechResult: "What was the exact issue?" });
    expect(turn.status).toBe(200);
    expect(turn.body).toContain("<Gather input=\"speech\"");
    expect(turn.body).toContain("speechModel=\"phone_call\"");
  }, 20_000);

  test("teammate laptop remote registration (/voice/register) enables two-way calls on a shared voice server without local run files", async () => {
    const { placeCallOnce, signCallRegistration } = await import("../reporter/phoneCall.ts");
    const { createLogger } = await import("../tools/log.ts");
    const { base, post } = await voice(env, {
      answer: async (q, ctx) => `Answered "${q}" using ${JSON.parse(ctx).teammateFact}`,
    });

    // Unsigned or wrong-signature /voice/register is refused with 403.
    const badRes = await fetch(`${base}/voice/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nightshift-signature": "sha256=deadbeef" },
      body: JSON.stringify({ runId: "teammate-run", callSid: newSid(), token: "ab".repeat(24), briefing: "hi", contextJson: "{}" }),
    });
    expect(badRes.status).toBe(403);

    // Teammate laptop places a call to +919960114113 using the shared voice server URL.
    const teammateSid = newSid();
    const fakeTwilioFetch = async () => ({ ok: true, status: 201, text: async () => JSON.stringify({ sid: teammateSid }) });
    const placedRes = await placeCallOnce({
      statePath: join(env.stateDir, "teammate-laptop-call.json"),
      config: {
        accountSid: SID,
        authToken: TOKEN,
        from: TWILIO_NUMBER,
        to: "+919960114113",
        voiceUrl: base.replace("http://", "https://"),
        healthFn: async () => true,
        fetchFn: fakeTwilioFetch,
        registerFn: (_url, init) => fetch(`${base}/voice/register`, init),
      },
      twiml: () => "<Response/>",
      remotePayload: () => ({
        briefing: "Good morning teammate! Found 2 flaky tests on your laptop.",
        contextJson: JSON.stringify({
          teammateFact: "checkout.test.ts race condition",
          flakyTests: [{ test: "checkout.test.ts" }, { test: "auth.test.ts" }],
          outcomes: [
            { test: "checkout.test.ts", status: "fixed" },
            { test: "auth.test.ts", status: "unresolved" },
          ],
        }),
      }),
      log: createLogger(join(env.logDir, "teammate-laptop.jsonl")),
      runId: "teammate-run-99",
    });

    expect(placedRes).toMatchObject({ state: "placed", mode: "two-way", callSid: teammateSid });
    const token = "token" in placedRes ? placedRes.token! : "";
    expect(token.length).toBe(48);

    // Twilio hits the shared voice server (with NO signature, Trial-style, using ?t=<token>) for a run that ONLY existed on the teammate's laptop!
    const ans = await post(`/voice/answer?t=${token}`, { CallSid: teammateSid, AccountSid: SID }, { signature: null });
    expect(ans.status).toBe(200);
    expect(ans.body).toContain("Found 2 flaky tests on your laptop.");

    const ask = await post(`/voice/ask?t=${token}`, { CallSid: teammateSid, AccountSid: SID, SpeechResult: "what broke?" }, { signature: null });
    expect(ask.status).toBe(200);
    expect(ask.body).toContain("checkout.test.ts race condition");
    expect(signCallRegistration(TOKEN, "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});
