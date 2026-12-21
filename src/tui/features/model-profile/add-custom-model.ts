import { discoverCustomProviderModels } from "../../../custom-provider-discovery.ts";
import { isValidCustomProviderId, saveCustomProvider, type CustomProviderProtocol } from "../../../profile-store.ts";
import { ALL_THINKING_LEVELS, THINKING_EFFORT_LEVELS } from "../../../pi-ai/thinking-levels.ts";
import type { ModelThinkingLevel, ThinkingLevel } from "../../../pi-ai/types.ts";
import type { CustomModelSetupState } from "../../types.ts";

export const INITIAL_CUSTOM_MODEL_SETUP: CustomModelSetupState = {
  field: "provider",
  provider: "",
  baseUrl: "",
  apiKey: "",
  protocol: "openai-completions",
  modelId: "",
  reasoning: false,
  reasoningLevels: [],
  thinkingLevel: "high",
  displayName: "",
};

/** Levels assumed when the user enables reasoning without listing levels. */
export const DEFAULT_REASONING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high"];

export type ReasoningLevelsChoice = { reasoning: false } | { reasoning: true; levels: ThinkingLevel[] };

/**
 * Parse the reasoning step: "no"/"off" disables reasoning, "yes"/empty enables
 * the base levels, and a comma/space separated list (e.g. "low,high,max")
 * enables exactly those levels, ordered by the shared level order.
 */
export function parseReasoningLevels(value: string): ReasoningLevelsChoice | null {
  const choice = parseReasoningChoice(value);
  if (choice === false) return { reasoning: false };
  if (choice === true) return { reasoning: true, levels: [...DEFAULT_REASONING_LEVELS] };
  const tokens = value.trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const requested = new Set<string>();
  for (const token of tokens) {
    if (token === "all") THINKING_EFFORT_LEVELS.forEach((level) => requested.add(level));
    else if ((THINKING_EFFORT_LEVELS as readonly string[]).includes(token)) requested.add(token);
    else return null;
  }
  return { reasoning: true, levels: THINKING_EFFORT_LEVELS.filter((level) => requested.has(level)) };
}

/** Default level for the chosen set: "high" when offered, otherwise the highest level. */
export function defaultLevelFor(levels: readonly ThinkingLevel[]): ModelThinkingLevel {
  if (levels.includes("high")) return "high";
  return levels[levels.length - 1] ?? "off";
}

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

/**
 * Parse the default-level step. When `levels` is given, only "off" or one of
 * those levels is accepted; an empty answer picks the set's default.
 */
export function parseThinkingLevel(value: string, levels?: readonly ThinkingLevel[]): ModelThinkingLevel | null {
  const normalized = value.trim().toLowerCase() as ModelThinkingLevel;
  if (!normalized && levels) return defaultLevelFor(levels);
  if (!ALL_THINKING_LEVELS.includes(normalized)) return null;
  if (levels && normalized !== "off" && !levels.includes(normalized as ThinkingLevel)) return null;
  return normalized;
}

export type CustomModelSaveResult = {
  models: string[];
  provider: string;
  /** Friendly name actually persisted for the provider (id when none was given). */
  displayName: string;
  /** Effort levels enabled when reasoning is on (empty when reasoning is off). */
  levels: string[];
};

/** Accept the picker-style provider/model reference without duplicating its provider. */
export function normalizeCustomModelId(provider: string, value: string): string {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmed = value.trim();
  const prefix = `${normalizedProvider}/`;
  return trimmed.toLowerCase().startsWith(prefix)
    ? trimmed.slice(prefix.length)
    : trimmed;
}

export async function saveDiscoveredCustomProvider(
  setup: CustomModelSetupState,
): Promise<CustomModelSaveResult> {
  const provider = setup.provider.trim().toLowerCase();
  const baseUrl = setup.baseUrl.trim().replace(/\/$/, "");
  if (!isValidCustomProviderId(provider)) {
    throw new Error("Provider id must start with a letter and contain only lowercase letters, numbers, or '-'.");
  }
  if (!baseUrl) throw new Error("Base URL is required.");

  const manualModelId = normalizeCustomModelId(provider, setup.modelId);
  if (manualModelId && /\s/.test(manualModelId)) {
    throw new Error("Model id must not contain whitespace.");
  }
  const discovered = manualModelId
    ? [{ id: manualModelId, name: manualModelId }]
    : await discoverCustomProviderModels(baseUrl, setup.protocol, setup.apiKey.trim());
  if (discovered.length === 0) throw new Error("No models were discovered from the provider.");
  const levels = setup.reasoningLevels.length > 0 ? setup.reasoningLevels : [...THINKING_EFFORT_LEVELS];
  const defaultThinkingLevel = setup.thinkingLevel === "off" || levels.includes(setup.thinkingLevel as ThinkingLevel)
    ? setup.thinkingLevel
    : defaultLevelFor(levels);
  const models = setup.reasoning
    ? discovered.map((model) => ({
        ...model,
        reasoning: true,
        reasoningEfforts: Object.fromEntries([
          ["off", null],
          ...levels.map((level) => [level, level]),
        ]),
        defaultThinkingLevel,
      }))
    : discovered;
  const displayName = setup.displayName.trim();
  await saveCustomProvider(provider, {
    ...(displayName ? { displayName } : {}),
    baseUrl,
    protocol: setup.protocol,
    apiKey: setup.apiKey.trim(),
    ...(setup.reasoning && setup.protocol === "openai-completions"
      ? { compat: { supportsReasoningEffort: true } }
      : {}),
    models,
  });
  return {
    provider,
    // The fallback is still useful as the auto-saved profile name, but an
    // empty display name must not replace the model id in UI chrome.
    displayName: displayName || provider,
    levels: setup.reasoning ? levels : [],
    models: discovered.map((model) => `${provider}/${model.id}`),
  };
}
