import { chatCompletionsModel, type ModelProvider } from "@future-agi/omega-core";

export interface ModelProviderConfig {
  id: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
}

const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";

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
  return chatCompletionsModel({
    id: config.id,
    baseUrl: config.baseUrl ?? DEFAULT_OPENAI_URL,
    apiKey: config.apiKey,
    model: config.model,
  });
}

/**
 * Resolves a pinned ModelProvider from env.
 * Supports OPENAI_API_KEY (api.openai.com), OPENROUTER_API_KEY (openrouter.ai),
 * or OMEGA_MODEL_API_KEY + OMEGA_MODEL_BASE_URL.
 */
export function createEnvModelProvider(role: "fixer" | "reviewer", env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const hasOpenRouter = Boolean(env.OPENROUTER_API_KEY);
  const hasOpenAI = Boolean(env.OPENAI_API_KEY);

  const apiKey = env.OPENROUTER_API_KEY ?? env.OPENAI_API_KEY ?? env.OMEGA_MODEL_API_KEY ?? "";
  const defaultBaseUrl = hasOpenRouter ? DEFAULT_OPENROUTER_URL : hasOpenAI ? DEFAULT_OPENAI_URL : DEFAULT_OPENROUTER_URL;
  const baseUrl = env.OPENROUTER_BASE_URL ?? env.OPENAI_BASE_URL ?? env.OMEGA_MODEL_BASE_URL ?? defaultBaseUrl;

  const defaultModel = hasOpenRouter ? "anthropic/claude-sonnet-4" : "gpt-5-nano";
  const model =
    role === "fixer"
      ? (env.NIGHTSHIFT_FIXER_MODEL ?? env.OMEGA_MODEL ?? defaultModel)
      : (env.NIGHTSHIFT_REVIEWER_MODEL ?? env.NIGHTSHIFT_FIXER_MODEL ?? env.OMEGA_MODEL ?? defaultModel);

  return createModelProvider({ id: `nightshift-${role}`, model, apiKey, baseUrl });
}
