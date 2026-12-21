import { chatCompletionsModel, structuredResponsesModel, type ModelProvider } from "@future-agi/omega-core";

export type ModelApi = "chat" | "responses";

export interface ModelProviderConfig {
  id: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  /** Which OpenAI API to call. Default: Responses on api.openai.com, Chat Completions elsewhere. */
  api?: ModelApi;
  /** Sent as the reasoning effort (e.g. "low"); absent means the model's default. */
  reasoningEffort?: string;
}

const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";

/**
 * The API to use for a base URL. Newer OpenAI models refuse function tools with reasoning on Chat
 * Completions, so OpenAI itself gets the Responses API; OpenRouter and other compatible servers
 * only speak Chat Completions.
 */
export function defaultModelApi(baseUrl: string): ModelApi {
  try {
    return new URL(baseUrl).hostname === "api.openai.com" ? "responses" : "chat";
  } catch {
    return "chat";
  }
}

/**
 * Builds an OpenAI-compatible Omega ModelProvider.
 */
export function createModelProvider(config: ModelProviderConfig): ModelProvider {
  if (!config.apiKey) {
    throw new Error("Missing API key. Set OPENAI_API_KEY or OPENROUTER_API_KEY in .env (see .env.example).");
  }
  if (!config.model) {
    throw new Error("Missing model id. Set NIGHTSHIFT_FIXER_MODEL / NIGHTSHIFT_REVIEWER_MODEL in .env.");
  }
  const baseUrl = config.baseUrl ?? DEFAULT_OPENAI_URL;
  const common = {
    id: config.id,
    baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
  };
  // store: false keeps prompts (repo code) out of OpenAI's stored responses.
  return (config.api ?? defaultModelApi(baseUrl)) === "responses" ? structuredResponsesModel({ ...common, store: false }) : chatCompletionsModel(common);
}

function modelApiFromEnv(value: string | undefined): ModelApi | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "chat" || value === "responses") return value;
  throw new Error(`NIGHTSHIFT_OPENAI_API must be "responses" or "chat", got "${value}"`);
}

/**
 * Resolves a pinned ModelProvider from env.
 * Supports OPENAI_API_KEY (api.openai.com), OPENROUTER_API_KEY (openrouter.ai),
 * or OMEGA_MODEL_API_KEY + OMEGA_MODEL_BASE_URL.
 * NIGHTSHIFT_OPENAI_API ("responses" | "chat") overrides the API choice, and
 * NIGHTSHIFT_REASONING_EFFORT sets the reasoning effort (default "low" on the Responses API).
 */
export function createEnvModelProvider(role: "fixer" | "reviewer", env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const hasOpenRouter = Boolean(env.OPENROUTER_API_KEY);
  const hasOpenAI = Boolean(env.OPENAI_API_KEY);

  const apiKey = env.OPENROUTER_API_KEY ?? env.OPENAI_API_KEY ?? env.OMEGA_MODEL_API_KEY ?? "";
  const defaultBaseUrl = hasOpenRouter ? DEFAULT_OPENROUTER_URL : hasOpenAI ? DEFAULT_OPENAI_URL : DEFAULT_OPENROUTER_URL;
  const baseUrl = env.OPENROUTER_BASE_URL ?? env.OPENAI_BASE_URL ?? env.OMEGA_MODEL_BASE_URL ?? defaultBaseUrl;

  const defaultModel = hasOpenRouter ? "anthropic/claude-sonnet-4" : "gpt-6-luna";
  const model =
    role === "fixer"
      ? (env.NIGHTSHIFT_FIXER_MODEL ?? env.OMEGA_MODEL ?? defaultModel)
      : (env.NIGHTSHIFT_REVIEWER_MODEL ?? env.NIGHTSHIFT_FIXER_MODEL ?? env.OMEGA_MODEL ?? defaultModel);

  const api = modelApiFromEnv(env.NIGHTSHIFT_OPENAI_API?.trim()) ?? defaultModelApi(baseUrl);
  const reasoningEffort = env.NIGHTSHIFT_REASONING_EFFORT?.trim() || (api === "responses" ? "low" : undefined);

  return createModelProvider({ id: `nightshift-${role}`, model, apiKey, baseUrl, api, ...(reasoningEffort ? { reasoningEffort } : {}) });
}
