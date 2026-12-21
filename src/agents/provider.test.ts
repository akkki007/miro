import { describe, expect, test } from "vitest";
import { createEnvModelProvider, createModelProvider, defaultModelApi } from "./provider.ts";

describe("model provider", () => {
  test("uses the Responses API on OpenAI itself and Chat Completions elsewhere", () => {
    expect(defaultModelApi("https://api.openai.com/v1")).toBe("responses");
    expect(defaultModelApi("https://openrouter.ai/api/v1")).toBe("chat");
    expect(defaultModelApi("http://localhost:8080/v1")).toBe("chat");
    expect(defaultModelApi("not a url")).toBe("chat");
  });

  test("builds a provider for each API, and refuses bad settings", () => {
    const base = { id: "p", model: "m", apiKey: "k" };
    expect(createModelProvider({ ...base, api: "responses", reasoningEffort: "low" }).id).toBe("p");
    expect(createModelProvider({ ...base, baseUrl: "https://openrouter.ai/api/v1" }).id).toBe("p");
    expect(() => createModelProvider({ ...base, apiKey: "" })).toThrow("Missing API key");
    expect(() => createModelProvider({ ...base, model: "" })).toThrow("Missing model id");

    expect(createEnvModelProvider("fixer", { OPENAI_API_KEY: "k" }).id).toBe("nightshift-fixer");
    expect(createEnvModelProvider("reviewer", { OPENAI_API_KEY: "k", NIGHTSHIFT_OPENAI_API: "chat" }).id).toBe("nightshift-reviewer");
    expect(() => createEnvModelProvider("fixer", { OPENAI_API_KEY: "k", NIGHTSHIFT_OPENAI_API: "soap" })).toThrow("NIGHTSHIFT_OPENAI_API");
  });
});
