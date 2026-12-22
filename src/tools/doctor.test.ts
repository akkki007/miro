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
});
