import { describe, expect, test } from "vitest";
import { formatDoctor, runDoctor } from "./doctor.ts";

const env = { OPENAI_API_KEY: "secret-test-key", SONAR_TOKEN: "secret-sonar-token" };
const finder = (missing: string[] = []) => (name: string) => missing.includes(name) ? name : `/bin/${name}`;
const opts = (overrides: Parameters<typeof runDoctor>[0] = {}) => ({ env, nodeVersion: "24.12.0", findExecutableFn: finder(), ...overrides });

describe("nightshift doctor", () => {
  test("all checks pass and format includes summary", async () => {
    const checks = await runDoctor(opts());
    expect(checks.every((check) => check.status === "ok")).toBe(true);
    expect(formatDoctor(checks)).toContain("ok    Node 24.12.0");
    expect(formatDoctor(checks)).toContain("Summary:");
  });

  test("fails for old Node, missing git, and absent or placeholder model keys", async () => {
    expect((await runDoctor(opts({ nodeVersion: "20.0.0" })))[0]?.status).toBe("fail");
    expect((await runDoctor(opts({ findExecutableFn: finder(["git"]) })))[1]?.status).toBe("fail");
    expect((await runDoctor(opts({ env: { SONAR_TOKEN: "x" } })))[4]?.status).toBe("fail");
    expect((await runDoctor(opts({ env: { OPENAI_API_KEY: "sk-examplehere" } })))[4]?.status).toBe("fail");
  });

  test("missing optional tools warn", async () => {
    const checks = await runDoctor(opts({ env: { OPENAI_API_KEY: "ok" }, findExecutableFn: finder(["gh", "tirion"]) }));
    expect(checks[2]?.status).toBe("warn");
    expect(checks[3]?.status).toBe("warn");
    expect(checks[5]?.status).toBe("warn");
  });

  test("lists the test toolchains found and missing, without failing for a missing one", async () => {
    const all = (await runDoctor(opts({ env: { OPENAI_API_KEY: "ok" } }))).find((c) => c.name === "Test frameworks");
    expect(all).toEqual({ name: "Test frameworks", status: "ok", detail: "Vitest, Jest, pytest (Python), Go, JUnit 5 (Java + Maven)" });
    const some = (await runDoctor(opts({ env: { OPENAI_API_KEY: "ok" }, findExecutableFn: finder(["go", "mvn"]) }))).find((c) => c.name === "Test frameworks");
    expect(some).toEqual({ name: "Test frameworks", status: "ok", detail: "Vitest, Jest, pytest (Python); not installed: Go, JUnit 5 (Java + Maven)" });
  });

  test("offline skips fetch; online maps 200, 401 and 500 safely", async () => {
    let calls = 0;
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-test-key");
      return new Response(null, { status: calls === 1 ? 200 : calls === 2 ? 401 : 500 });
    }) as typeof fetch;
    await runDoctor(opts({ fetchFn }));
    expect(calls).toBe(0);
    expect((await runDoctor(opts({ online: true, fetchFn }))).at(-1)?.status).toBe("ok");
    expect((await runDoctor(opts({ online: true, fetchFn }))).at(-1)?.status).toBe("fail");
    expect((await runDoctor(opts({ online: true, fetchFn }))).at(-1)?.status).toBe("warn");
  });

  test("never exposes API or Sonar secrets", async () => {
    const checks = await runDoctor(opts({ online: true, fetchFn: (async () => { throw new Error("secret-test-key secret-sonar-token"); }) as typeof fetch }));
    const output = formatDoctor(checks);
    for (const secret of ["secret-test-key", "secret-sonar-token"]) {
      expect(checks.some((check) => check.detail.includes(secret))).toBe(false);
      expect(output).not.toContain(secret);
    }
  });
  test("treats the .env.example placeholders as missing keys", async () => {
    for (const key of ["your-openai-key", "sk-proj-abc...here"]) {
      const checks = await runDoctor(opts({ env: { OPENAI_API_KEY: key } }));
      expect(checks.find((check) => check.name === "Model API key")?.status).toBe("fail");
    }
  });

  test("checks an OpenRouter key against OpenRouter, and an OpenAI key against OpenAI", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await runDoctor(opts({ env: { OPENROUTER_API_KEY: "or-test-key", NIGHTSHIFT_FIXER_MODEL: "vendor/model" }, online: true, fetchFn }));
    await runDoctor(opts({ env: { OPENAI_API_KEY: "oa-test-key" }, online: true, fetchFn }));
    expect(urls).toEqual(["https://openrouter.ai/api/v1/models/vendor%2Fmodel", "https://api.openai.com/v1/models/gpt-6-luna"]);
  });

  describe("Morning Call", () => {
    const sid = `AC${"b".repeat(32)}`;
    const call = { OPENAI_API_KEY: "ok", TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: "twilio-secret", TWILIO_FROM: "+15005550006", NIGHTSHIFT_CALL_TO: "+919876543210" };
    const callCheck = async (e: NodeJS.ProcessEnv) => (await runDoctor(opts({ env: e }))).find((c) => c.name === "Morning Call");

    test("off is fine, half set up warns, and the numbers are masked", async () => {
      expect((await callCheck({ OPENAI_API_KEY: "ok" }))?.status).toBe("ok");
      expect(await callCheck({ ...call, TWILIO_FROM: "" })).toMatchObject({ status: "warn", detail: "incomplete, no call will be placed; missing TWILIO_FROM" });
      expect(await callCheck({ ...call, NIGHTSHIFT_CALL_TO: "09876543210" })).toMatchObject({ status: "warn", detail: expect.stringContaining("E.164") });
      expect(await callCheck(call)).toEqual({ name: "Morning Call", status: "ok", detail: "on: calls +91…3210 from +15…0006, voice Polly.Joanna" });
    });

    test("online asks Twilio about the credentials, the number and the verified caller, and never places a call", async () => {
      const twilio = (account: number, type: string, owns: boolean, verified: boolean) => {
        const urls: string[] = [];
        const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          urls.push(`${init?.method} ${url}`);
          if (url.includes("/v1/models/")) return new Response(null, { status: 200 });
          if (url.endsWith(`${sid}.json`)) return Response.json({ type }, { status: account });
          if (url.includes("IncomingPhoneNumbers")) return Response.json({ incoming_phone_numbers: owns ? [{}] : [] });
          return Response.json({ outgoing_caller_ids: verified ? [{}] : [] });
        }) as typeof fetch;
        return { urls, fetchFn };
      };
      const run = async (t: ReturnType<typeof twilio>) => (await runDoctor(opts({ env: call, online: true, fetchFn: t.fetchFn }))).find((c) => c.name === "Twilio access");

      const good = twilio(200, "Trial", true, true);
      expect(await run(good)).toMatchObject({ status: "ok", detail: "Twilio accepted the credentials (trial account); no call was placed" });
      expect(good.urls.every((u) => u.startsWith("GET "))).toBe(true);
      expect(await run(twilio(401, "Trial", true, true))).toMatchObject({ status: "fail", detail: expect.stringContaining("HTTP 401") });
      expect(await run(twilio(200, "Trial", false, true))).toMatchObject({ status: "fail", detail: "TWILIO_FROM is not a phone number on this Twilio account" });
      expect(await run(twilio(200, "Trial", true, false))).toMatchObject({ status: "fail", detail: expect.stringContaining("verify NIGHTSHIFT_CALL_TO") });
      expect(await run(twilio(200, "Full", true, false))).toMatchObject({ status: "ok", detail: expect.stringContaining("paid account") });
      // The model check stays last, after the Twilio one.
      expect((await runDoctor(opts({ env: call, online: true, fetchFn: good.fetchFn }))).at(-1)?.name).toBe("Model API access");
      const output = formatDoctor(await runDoctor(opts({ env: call, online: true, fetchFn: good.fetchFn })));
      expect(output).not.toContain("twilio-secret");
      expect(output).not.toContain("+919876543210");
    });

    test("the two-way call is optional, checks its settings offline, and its health through the tunnel online", async () => {
      const check = async (e: NodeJS.ProcessEnv) => (await runDoctor(opts({ env: e }))).find((c) => c.name === "Two-way call");
      expect(await check(call)).toMatchObject({ status: "ok", detail: expect.stringContaining("off; calls are one-way") });
      expect(await check({ ...call, NIGHTSHIFT_VOICE_PUBLIC_URL: "http://abc.trycloudflare.com" })).toMatchObject({ status: "warn", detail: expect.stringContaining("https") });
      expect(await check({ ...call, NIGHTSHIFT_VOICE_PUBLIC_URL: "https://abc.trycloudflare.com", NIGHTSHIFT_CALL_PIN: "12" })).toMatchObject({ status: "warn", detail: expect.stringContaining("4 to 8 digits") });
      const on = { ...call, NIGHTSHIFT_VOICE_PUBLIC_URL: "https://abc.trycloudflare.com/", NIGHTSHIFT_CALL_PIN: "4321" };
      const offline = await check(on);
      expect(offline).toMatchObject({ status: "ok", detail: expect.stringContaining("approve by phone on") });
      expect(offline?.detail).not.toContain("4321");

      const fetchWith = (health: () => Response) => (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/voice/health")) return health();
        if (url.includes("/v1/models/")) return new Response(null, { status: 200 });
        if (url.endsWith(`${sid}.json`)) return Response.json({ type: "Full" });
        return Response.json({ incoming_phone_numbers: [{}] });
      }) as typeof fetch;
      const reach = async (health: () => Response) => (await runDoctor(opts({ env: on, online: true, fetchFn: fetchWith(health) }))).find((c) => c.name === "Voice server");
      expect(await reach(() => new Response("ok"))).toMatchObject({ status: "ok" });
      expect(await reach(() => new Response("bad gateway", { status: 502 }))).toMatchObject({ status: "warn", detail: expect.stringContaining("HTTP 502") });
      expect(await reach(() => { throw new Error("down"); })).toMatchObject({ status: "warn", detail: expect.stringContaining("not reachable") });
      expect((await runDoctor(opts({ env: call, online: true, fetchFn: fetchWith(() => new Response("ok")) }))).some((c) => c.name === "Voice server")).toBe(false);
    });
  });
});
