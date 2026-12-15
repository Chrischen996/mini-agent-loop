import { discoverCustomProviderModels } from "../../../custom-provider-discovery.ts";
import { saveCustomProvider, type CustomProviderProtocol } from "../../../profile-store.ts";
import { ALL_THINKING_LEVELS } from "../../../pi-ai/thinking-levels.ts";
import type { ModelThinkingLevel } from "../../../pi-ai/types.ts";
import type { CustomModelSetupState } from "../../types.ts";

export const INITIAL_CUSTOM_MODEL_SETUP: CustomModelSetupState = {
  field: "provider",
  provider: "",
  baseUrl: "",
  apiKey: "",
  protocol: "openai-completions",
  reasoning: false,
  thinkingLevel: "high",
};

export function parseCustomProviderProtocol(value: string): CustomProviderProtocol | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "openai" || normalized === "chat" || normalized === "completions") {
    return "openai-completions";
  }
  if (normalized === "responses" || normalized === "openai-responses") return "openai-responses";
  if (normalized === "anthropic" || normalized === "messages" || normalized === "anthropic-messages") {
    return "anthropic-messages";
  }
  return null;
}

export function parseReasoningChoice(value: string): boolean | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "y" || normalized === "yes" || normalized === "on" || normalized === "true") return true;
  if (normalized === "n" || normalized === "no" || normalized === "off" || normalized === "false") return false;
  return null;
}

export function parseThinkingLevel(value: string): ModelThinkingLevel | null {
  const normalized = value.trim().toLowerCase() as ModelThinkingLevel;
  return ALL_THINKING_LEVELS.includes(normalized) ? normalized : null;
}

export type CustomModelSaveResult = {
  models: string[];
  provider: string;
};

export async function saveDiscoveredCustomProvider(
  setup: CustomModelSetupState,
): Promise<CustomModelSaveResult> {
  const provider = setup.provider.trim().toLowerCase();
  const baseUrl = setup.baseUrl.trim().replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(provider)) {
    throw new Error("Provider id must contain only letters, numbers, '-' or '_'.");
  }
  if (!baseUrl) throw new Error("Base URL is required.");

  const discovered = await discoverCustomProviderModels(baseUrl, setup.protocol, setup.apiKey.trim());
  if (discovered.length === 0) throw new Error("No models were discovered from the provider.");
  const models = setup.reasoning
    ? discovered.map((model) => ({
        ...model,
        reasoning: true,
        reasoningEfforts: Object.fromEntries(
          ALL_THINKING_LEVELS.map((level) => [level, level === "off" ? null : level]),
        ),
        defaultThinkingLevel: setup.thinkingLevel,
      }))
    : discovered;
  await saveCustomProvider(provider, {
    displayName: provider,
    baseUrl,
    protocol: setup.protocol,
    apiKey: setup.apiKey.trim(),
    ...(setup.reasoning && setup.protocol === "openai-completions"
      ? { compat: { supportsReasoningEffort: true } }
      : {}),
    models,
  });
  return { provider, models: discovered.map((model) => `${provider}/${model.id}`) };
}
