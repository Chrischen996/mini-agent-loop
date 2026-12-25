import { discoverCustomProviderModels } from "../../../custom-provider-discovery.ts";
import {
  isValidCustomProviderId,
  loadProfileStore,
  normalizeUrl,
  saveCustomProviderWithProfiles,
  type CustomProviderModel,
  type CustomProviderProfile,
  type CustomProviderProtocol,
  type CustomThinkingCompat,
  type ModelProfileStore,
} from "../../../profile-store.ts";
import { ALL_THINKING_LEVELS, THINKING_EFFORT_LEVELS } from "../../../pi-ai/thinking-levels.ts";
import type { ModelThinkingLevel, ThinkingLevel } from "../../../pi-ai/types.ts";
import type { CustomModelSetupField, CustomModelSetupState } from "../../types.ts";
import { API_PROTOCOL_CHOICES } from "../../model-protocol-choices.ts";
import {
  normalizeCustomModelId,
  resolveManualModelId,
} from "./manual-model-check.ts";

export { parseApiProtocol as parseCustomProviderProtocol } from "../../model-protocol-choices.ts";
export { normalizeCustomModelId } from "./manual-model-check.ts";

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
  choiceIndex: 0,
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

export function parseReasoningChoice(value: string): boolean | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "y" || normalized === "yes" || normalized === "on" || normalized === "true") return true;
  if (normalized === "n" || normalized === "no" || normalized === "off" || normalized === "false") return false;
  return null;
}

const KEYLESS_API_KEY_INPUTS = new Set(["none", "keyless", "no-key"]);

export function isKeylessApiKeyInput(value: string): boolean {
  return KEYLESS_API_KEY_INPUTS.has(value.trim().toLowerCase());
}

export type CustomModelCapabilitiesInput = {
  contextWindow?: number;
  maxTokens?: number;
  imageInput?: boolean;
};

export type CustomModelCapabilitiesParseResult =
  | { ok: true; value: CustomModelCapabilitiesInput }
  | { ok: false; error: string };

/**
 * Parse the capabilities step:
 * - empty keeps discovered/existing defaults;
 * - numbers set contextWindow[,maxTokens] in comma/whitespace separated tokens;
 * - "image"/"text" sets image input on or off (repeatable with numbers).
 */
export function parseCustomModelCapabilities(value: string): CustomModelCapabilitiesParseResult {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return { ok: true, value: {} };
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  const numbers: number[] = [];
  const result: CustomModelCapabilitiesInput = {};
  for (const token of tokens) {
    if (token === "image") {
      result.imageInput = true;
      continue;
    }
    if (token === "text") {
      result.imageInput = false;
      continue;
    }
    if (!/^\d+$/.test(token)) {
      return {
        ok: false,
        error: `Invalid capability token "${token}". Use contextWindow[,maxTokens] and optional "image" (e.g. 262144,32768,image).`,
      };
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { ok: false, error: `Capability value "${token}" must be a positive integer.` };
    }
    numbers.push(parsed);
  }
  if (numbers.length > 2) {
    return { ok: false, error: "Provide at most two numbers: contextWindow and maxTokens." };
  }
  if (numbers[0] !== undefined) result.contextWindow = numbers[0];
  if (numbers[1] !== undefined) result.maxTokens = numbers[1];
  if (result.contextWindow !== undefined && result.maxTokens !== undefined && result.maxTokens >= result.contextWindow) {
    return { ok: false, error: "maxTokens must be smaller than contextWindow." };
  }
  return { ok: true, value: result };
}

export function parseThinkingFormat(value: string): NonNullable<CustomThinkingCompat["thinkingFormat"]> | undefined | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "default" || normalized === "auto") return undefined;
  return (THINKING_FORMAT_VALUES as readonly string[]).includes(normalized)
    ? (normalized as NonNullable<CustomThinkingCompat["thinkingFormat"]>)
    : null;
}

export function parseReasoningEffortSupport(value: string): "auto" | "yes" | "no" | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "auto" || normalized === "default") return "auto";
  if (normalized === "yes" || normalized === "true") return "yes";
  if (normalized === "no" || normalized === "false") return "no";
  return null;
}

/** Whether the advanced thinking-format / reasoning_effort pickers apply. */
export function supportsThinkingCompatSetup(setup: Pick<CustomModelSetupState, "protocol" | "reasoning">): boolean {
  return setup.protocol === "openai-completions" && setup.reasoning === true;
}

export function afterCapabilitiesField(setup: Pick<CustomModelSetupState, "protocol" | "reasoning">): CustomModelSetupField {
  return supportsThinkingCompatSetup(setup) ? "thinkingFormat" : "displayName";
}

/** One row of a wizard choice picker. `value` is what the step parser receives. */
export type CustomModelChoiceOption = {
  value: string;
  label: string;
  /** Secondary hint rendered after the label (e.g. the API name). */
  description?: string;
};

/** Request/response format picker shown right after the API key. */
export const PROTOCOL_CHOICE_OPTIONS: readonly CustomModelChoiceOption[] = API_PROTOCOL_CHOICES;

/** Reasoning picker: whether the model exposes thinking levels at all. */
export const REASONING_CHOICE_OPTIONS: readonly CustomModelChoiceOption[] = [
  { value: "no", label: "No" },
  { value: "yes", label: "Yes" },
];

/** The 9 thinkingFormat values accepted by profile-store validateThinkingCompat. */
export const THINKING_FORMAT_VALUES = [
  "openai",
  "deepseek",
  "openrouter",
  "qwen",
  "qwen-chat-template",
  "zai",
  "together",
  "string-thinking",
  "ant-ling",
] as const;

export const THINKING_FORMAT_CHOICE_OPTIONS: readonly CustomModelChoiceOption[] = [
  { value: "default", label: "Default (keep existing / OpenAI)" },
  ...THINKING_FORMAT_VALUES.map((value) => ({ value, label: value })),
];

export const REASONING_EFFORT_SUPPORT_CHOICE_OPTIONS: readonly CustomModelChoiceOption[] = [
  { value: "auto", label: "Auto-detect", description: "Use the gateway's detected default" },
  { value: "yes", label: "Send reasoning_effort", description: "Gateway accepts reasoning_effort levels" },
  { value: "no", label: "Thinking on/off only", description: "Do not send reasoning_effort" },
];

/** Default-thinking-level picker: "off" or one of the enabled effort levels. */
export function thinkingLevelChoiceOptions(
  levels: readonly ThinkingLevel[] = DEFAULT_REASONING_LEVELS,
): CustomModelChoiceOption[] {
  return [
    { value: "off", label: "off" },
    ...levels.map((level) => ({ value: level, label: level })),
  ];
}

/**
 * Options the wizard shows as a picker for the current field; empty for
 * free-text fields. Protocol picks the request/response format from the
 * provider's API, reasoning enables thinking levels, thinkingLevel picks
 * the default one, and targetModel lists the discovered models.
 */
export function customModelChoiceOptions(setup: CustomModelSetupState): CustomModelChoiceOption[] {
  if (setup.field === "protocol") return [...PROTOCOL_CHOICE_OPTIONS];
  if (setup.field === "reasoning") return [...REASONING_CHOICE_OPTIONS];
  if (setup.field === "thinkingLevel") {
    return thinkingLevelChoiceOptions(setup.reasoningLevels.length > 0 ? setup.reasoningLevels : DEFAULT_REASONING_LEVELS);
  }
  if (setup.field === "thinkingFormat") return [...THINKING_FORMAT_CHOICE_OPTIONS];
  if (setup.field === "reasoningEffortSupport") return [...REASONING_EFFORT_SUPPORT_CHOICE_OPTIONS];
  if (setup.field === "targetModel") {
    return (setup.discoveredModels ?? []).map((model) => ({ value: model, label: model }));
  }
  return [];
}

/** Picker row that matches the setup's current value, or 0 when none does. */
export function defaultChoiceIndex(setup: CustomModelSetupState): number {
  const options = customModelChoiceOptions(setup);
  if (options.length === 0) return 0;
  const current = setup.field === "protocol"
    ? setup.protocol
    : setup.field === "reasoning"
      ? (setup.reasoning ? "yes" : "no")
      : setup.field === "thinkingLevel"
        ? setup.thinkingLevel
        : setup.field === "thinkingFormat"
          ? (setup.thinkingFormat && String(setup.thinkingFormat) !== "default" ? setup.thinkingFormat : "default")
          : setup.field === "reasoningEffortSupport"
            ? (setup.reasoningEffortSupport ?? "auto")
            : setup.field === "targetModel"
              ? (setup.targetModel ?? "")
              : "";
  const index = options.findIndex((option) => option.value === current);
  return index >= 0 ? index : 0;
}

const CUSTOM_MODEL_FIELD_ORDER: readonly CustomModelSetupField[] = [
  "provider",
  "baseUrl",
  "apiKey",
  "protocol",
  "modelId",
  "reasoning",
  "thinkingLevel",
  "capabilities",
  "thinkingFormat",
  "reasoningEffortSupport",
  "displayName",
  "targetModel",
];

function reachedField(setup: CustomModelSetupState, target: CustomModelSetupField): boolean {
  return CUSTOM_MODEL_FIELD_ORDER.indexOf(setup.field) >= CUSTOM_MODEL_FIELD_ORDER.indexOf(target);
}

export function customModelChoiceTitle(setup: CustomModelSetupState): string {
  if (setup.field === "protocol") return "Default request/response format";
  if (setup.field === "reasoning") return "Reasoning levels?";
  if (setup.field === "thinkingFormat") return "Thinking format";
  if (setup.field === "reasoningEffortSupport") return "Reasoning effort support";
  if (setup.field === "targetModel") return "Choose target model (↑↓ or type id / number / all)";
  return "Default thinking level";
}

function capabilitiesSummaryText(setup: CustomModelSetupState): string {
  if (setup.field === "capabilities") return "editing";
  const parts: string[] = [];
  if (setup.contextWindow !== undefined) parts.push(`ctx ${setup.contextWindow}`);
  if (setup.maxTokens !== undefined) parts.push(`max ${setup.maxTokens}`);
  if (setup.imageInput !== undefined) parts.push(setup.imageInput ? "image" : "text");
  return parts.length > 0 ? parts.join(", ") : "default";
}

/** Compact, progressive summary rows shared by Ink and headless overlays. */
export function customModelSummaryLines(
  setup: CustomModelSetupState,
): Array<{ key: string; text: string; dim?: boolean }> {
  const lines: Array<{ key: string; text: string; dim?: boolean }> = [
    { key: "provider", text: `Provider: ${setup.field === "provider" ? "editing" : setup.provider}` },
  ];
  if (reachedField(setup, "baseUrl")) {
    lines.push({ key: "url", text: `Base URL: ${setup.field === "baseUrl" ? "editing" : setup.baseUrl}`, dim: true });
  }
  if (reachedField(setup, "apiKey")) {
    const keyLabel = setup.field === "apiKey" ? "editing" : (setup.keyless ? "none (no auth)" : "set");
    lines.push({ key: "key", text: `API key: ${keyLabel}`, dim: true });
  }
  if (reachedField(setup, "protocol")) {
    const protocolText = `Protocol: ${setup.field === "protocol" ? "editing" : setup.protocol}`;
    if (reachedField(setup, "capabilities")) {
      const modelText = `Model id: ${setup.modelId || "discover from /models"}`;
      lines.push({ key: "protocol", text: `${protocolText} · ${modelText}` });
    } else {
      lines.push({ key: "protocol", text: protocolText });
    }
  }
  if (reachedField(setup, "modelId") && !reachedField(setup, "capabilities")) {
    lines.push({
      key: "id",
      text: `Model id: ${setup.field === "modelId" ? "editing (optional)" : (setup.modelId || "discover from /models")}`,
    });
  }
  if (reachedField(setup, "reasoning")) {
    const reasoningText = setup.field === "reasoning"
      ? "editing"
      : (setup.reasoning ? (setup.reasoningLevels?.join(", ") || "yes") : "no");
    const levelText = setup.reasoning || setup.field === "thinkingLevel"
      ? ` · Thinking level: ${setup.field === "thinkingLevel" ? "editing" : setup.thinkingLevel}`
      : "";
    lines.push({ key: "reasoning", text: `Reasoning: ${reasoningText}${levelText}` });
  }
  if (
    reachedField(setup, "capabilities")
    && (
      setup.field === "capabilities"
      || setup.contextWindow !== undefined
      || setup.maxTokens !== undefined
      || setup.imageInput !== undefined
    )
  ) {
    lines.push({ key: "capabilities", text: `Capabilities: ${capabilitiesSummaryText(setup)}` });
  }
  if (
    reachedField(setup, "thinkingFormat")
    && (
      supportsThinkingCompatSetup(setup)
      || setup.field === "thinkingFormat"
      || setup.field === "reasoningEffortSupport"
      || Boolean(setup.thinkingFormat)
      || Boolean(setup.reasoningEffortSupport)
    )
  ) {
    const formatValue = String(setup.thinkingFormat ?? "");
    const formatText = setup.field === "thinkingFormat"
      ? "editing"
      : (formatValue && formatValue !== "default" ? formatValue : "default");
    const effortText = setup.field === "reasoningEffortSupport"
      ? "editing"
      : (setup.reasoningEffortSupport ?? "auto");
    lines.push({
      key: "thinking-compat",
      text: `Thinking format: ${formatText} · Reasoning effort: ${effortText}`,
    });
  }
  if (reachedField(setup, "displayName") || Boolean(setup.displayName)) {
    lines.push({
      key: "display-name",
      text: `Display name: ${setup.field === "displayName" ? (setup.displayName ? `${setup.displayName} (editing)` : "editing") : (setup.displayName || setup.provider)}`,
    });
  }
  return lines;
}

/** Bottom hint row for free-text steps of the custom-model wizard. */
export function customModelTextHint(setup: CustomModelSetupState): string {
  if (setup.saving) return "Esc cancel  ·  Enter ignored while saving";
  if (setup.field === "capabilities") return "Enter keeps defaults  ·  e.g. 262144,32768 or image  ·  Esc cancel";
  if (setup.field === "displayName") return "Enter saves display name (optional)  ·  Esc cancel";
  if (setup.field === "apiKey") return "Enter continues  ·  type 'none' for no-auth local gateway  ·  Esc cancel";
  if (setup.field === "modelId") return "Enter checks /models  ·  blank discovers all  ·  prefix ! saves verbatim  ·  Esc cancel";
  return "Esc cancel  ·  Enter continue  ·  model id: Enter discovers";
}

/** Live status row while the wizard is checking discovery or saving. */
export function customModelSavingText(setup: Pick<CustomModelSetupState, "field" | "modelId">): string {
  if (setup.field === "modelId") return "Checking model id against /models…";
  return setup.modelId.trim() ? "Saving custom model…" : "Discovering models and saving…";
}

/** Prompt placeholder for a custom-model wizard field. */
export function customModelPromptPlaceholder(field: CustomModelSetupField | undefined): string {
  switch (field) {
    case "provider":
      return "Enter a provider id (lowercase letters, numbers, and '-')";
    case "baseUrl":
      return "Enter Base URL";
    case "apiKey":
      return "Enter API key (or type 'none' for a local gateway without authentication)";
    case "protocol":
      return "Default request/response format: ↑↓ Chat Completions, Responses, or Messages, Enter confirm";
    case "modelId":
      return "Enter model id (checked against /models; blank discovers all; prefix ! saves verbatim)";
    case "reasoning":
      return "Reasoning? ↑↓ No/Yes, Enter confirm (or type no/yes/all/list)";
    case "thinkingLevel":
      return "Default thinking level: ↑↓ off or an enabled level, Enter confirm";
    case "capabilities":
      return "Context window, max tokens, image input? (Enter keeps defaults)";
    case "thinkingFormat":
      return "Thinking format: ↑↓ choose, Enter confirm (or type default/format)";
    case "reasoningEffortSupport":
      return "Reasoning effort support: ↑↓ choose auto/yes/no, Enter confirm";
    case "displayName":
      return "Enter a provider display name (optional; Enter keeps the provider id)";
    case "targetModel":
      return "Target model: ↑↓ choose, or type model id / number / all, Enter confirm";
    default:
      return "Default thinking level: off, minimal, low, medium, high, xhigh, max, or ultra";
  }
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
  /** Model references selected in this save (ordered by selection). */
  selectedModels?: string[];
  provider: string;
  /** Friendly name actually persisted for the provider (id when none was given). */
  displayName: string;
  /** Effort levels enabled when reasoning is on (empty when reasoning is off). */
  levels: string[];
  /** Names of profiles written in this save, in creation order. */
  profileNames?: string[];
  /** All model references persisted on the provider. */
  allModels?: string[];
  /** How the saved model id was verified ("discovered" for blank modelId). */
  verification?: "discovered" | "gateway" | "manual-fallback";
  /** Original shorthand when the gateway resolved it to a namespaced id. */
  resolvedModelId?: { from: string; to: string };
  /** Why `/models` was unavailable when the id was saved manually. */
  fallbackReason?: string;
};

export type CustomProviderBaseUrlValidation =
  | { ok: true; baseUrl: string }
  | { ok: false; error: string };

/** Validate and normalize the API base URL before any request is made. */
export function validateCustomProviderBaseUrl(value: string): CustomProviderBaseUrlValidation {
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: "Base URL is required." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: "Base URL must be a valid URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Base URL must use http or https." };
  }
  if (url.username || url.password || url.search || url.hash) {
    return { ok: false, error: "Base URL must not include credentials, a query string, or a fragment." };
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (/\/(?:chat\/completions|responses|messages|models)$/i.test(path)) {
    return {
      ok: false,
      error: "Enter the API base URL without /chat/completions, /responses, /messages, or /models.",
    };
  }
  return { ok: true, baseUrl: url.toString().replace(/\/+$/, "") };
}

/** Merge newly added models into a provider without dropping previously saved models. */
export function mergeCustomProviderModels(
  existing: readonly CustomProviderModel[],
  incoming: readonly CustomProviderModel[],
): CustomProviderModel[] {
  const merged = new Map<string, CustomProviderModel>();
  for (const model of existing) merged.set(model.id.toLowerCase(), model);
  for (const model of incoming) {
    const key = model.id.toLowerCase();
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, model);
      continue;
    }
    const combined: CustomProviderModel = { ...prior, ...model };
    if (prior.name && (!model.name || model.name === model.id)) combined.name = prior.name;
    if (prior.compat || model.compat) combined.compat = { ...(prior.compat ?? {}), ...(model.compat ?? {}) };
    if (model.reasoning === false) {
      delete combined.reasoningEfforts;
      delete combined.defaultThinkingLevel;
    }
    merged.set(key, combined);
  }
  return [...merged.values()];
}

type ResolvedCustomProviderSave = {
  provider: string;
  displayName: string;
  levels: ModelThinkingLevel[];
  defaultThinkingLevel: ModelThinkingLevel;
  providerProfile: CustomProviderProfile;
  incomingModels: CustomProviderModel[];
  manualModelId: string;
  manualModelSource?: "gateway" | "manual-fallback";
  manualModelResolvedFrom?: string;
  manualModelFallbackReason?: string;
};

async function prepareCustomProviderSave(
  setup: CustomModelSetupState,
  signal?: AbortSignal,
): Promise<ResolvedCustomProviderSave> {
  const provider = setup.provider.trim().toLowerCase();
  if (!isValidCustomProviderId(provider)) {
    throw new Error("Provider id must start with a letter and contain only lowercase letters, numbers, or '-'.");
  }
  const baseUrlValidation = validateCustomProviderBaseUrl(setup.baseUrl);
  if (!baseUrlValidation.ok) throw new Error(baseUrlValidation.error);
  const baseUrl = baseUrlValidation.baseUrl;
  if (signal?.aborted) throw new Error("Model discovery was cancelled.");

  const keyless = setup.keyless === true;
  const apiKey = keyless ? "" : setup.apiKey.trim();
  const store = await loadProfileStore();
  const existing = store.customProviders?.[provider];
  const keyMatches = existing
    ? (keyless
        ? (existing.keyless === true || existing.apiKey === "")
        : (existing.keyless !== true && existing.apiKey !== "" && existing.apiKey === apiKey))
    : true;
  if (
    existing
    && (
      normalizeUrl(existing.baseUrl) !== baseUrl
      || existing.protocol !== setup.protocol
      || !keyMatches
    )
  ) {
    throw new Error(
      `Provider "${provider}" already exists with different connection settings. `
      + "Press Esc and retry with another provider id or its existing Base URL, protocol, and API key.",
    );
  }

  const currentModelId = setup.modelId.trim();
  let manualModelDef: CustomProviderModel | undefined;
  let manualModelSource: "gateway" | "manual-fallback" | undefined;
  let manualModelResolvedFrom: string | undefined;
  let manualModelFallbackReason: string | undefined;
  if (currentModelId) {
    const cached = setup.manualModelDef && (
      setup.manualModelDef.id.toLowerCase() === currentModelId.toLowerCase()
      || setup.manualModelInput === currentModelId
    )
      ? setup.manualModelDef
      : undefined;
    if (cached) {
      manualModelDef = { ...cached };
      manualModelSource = setup.manualModelSource ?? "gateway";
      manualModelResolvedFrom = setup.manualModelResolvedFrom;
      manualModelFallbackReason = setup.manualModelFallbackReason;
    } else {
      const resolved = await resolveManualModelId({
        provider,
        baseUrl,
        protocol: setup.protocol,
        apiKey,
        ...(keyless ? { keyless: true } : {}),
        modelId: currentModelId,
      }, signal);
      if (!resolved.ok) throw new Error(resolved.error);
      manualModelDef = { ...resolved.model };
      manualModelSource = resolved.source;
      manualModelResolvedFrom = resolved.resolvedFrom;
      manualModelFallbackReason = resolved.fallbackReason;
    }
  }
  const manualModelId = manualModelDef?.id ?? "";
  if (provider === "custom" && manualModelId.toLowerCase() === "add-custom-model") {
    throw new Error('The model id "add-custom-model" is reserved for the custom-model wizard.');
  }
  const discovered: CustomProviderModel[] = manualModelDef
    ? [manualModelDef]
    : setup.discoveredModelDefs && setup.discoveredModelDefs.length > 0
      ? setup.discoveredModelDefs.map((model) => ({ ...model }))
      : await discoverCustomProviderModels(baseUrl, setup.protocol, apiKey, signal);
  if (signal?.aborted) throw new Error("Model discovery was cancelled.");
  if (discovered.length === 0) throw new Error("No models were discovered from the provider.");
  if (provider === "custom" && discovered.some((model) => model.id.toLowerCase() === "add-custom-model")) {
    throw new Error('The model id "add-custom-model" is reserved for the custom-model wizard.');
  }

  const levels: ModelThinkingLevel[] = setup.reasoningLevels.length > 0
    ? [...setup.reasoningLevels]
    : [...THINKING_EFFORT_LEVELS];
  const defaultThinkingLevel: ModelThinkingLevel = setup.thinkingLevel === "off" || levels.includes(setup.thinkingLevel)
    ? setup.thinkingLevel
    : defaultLevelFor(levels as ThinkingLevel[]);

  const compatOpenAI = setup.protocol === "openai-completions";
  const formatValue = String(setup.thinkingFormat ?? "");
  const requestedFormat = compatOpenAI && formatValue && formatValue !== "default"
    ? (formatValue as CustomThinkingCompat["thinkingFormat"])
    : undefined;
  const existingCompat = compatOpenAI ? existing?.compat : undefined;
  const existingEffort = existingCompat && Object.hasOwn(existingCompat, "supportsReasoningEffort")
    ? existingCompat.supportsReasoningEffort
    : undefined;
  const supportsReasoningEffort = !compatOpenAI
    ? undefined
    : setup.reasoningEffortSupport === "yes"
      ? true
      : setup.reasoningEffortSupport === "no"
        ? false
        : existingEffort;

  const providerCompat: CustomThinkingCompat = compatOpenAI
    ? {
        ...(existingCompat ?? {}),
        ...(requestedFormat ? { thinkingFormat: requestedFormat } : {}),
        ...(supportsReasoningEffort !== undefined ? { supportsReasoningEffort } : {}),
      }
    : {};
  const modelCompat: CustomThinkingCompat = {
    ...(providerCompat.thinkingFormat ? { thinkingFormat: providerCompat.thinkingFormat } : {}),
    ...(providerCompat.supportsReasoningEffort !== undefined
      ? { supportsReasoningEffort: providerCompat.supportsReasoningEffort }
      : {}),
  };

  const existingModels = new Map((existing?.models ?? []).map((model) => [model.id.toLowerCase(), model]));
  const models: CustomProviderModel[] = discovered.map((model) => {
    const prior = manualModelDef ? existingModels.get(model.id.toLowerCase()) : undefined;
    const contextWindow = setup.contextWindow ?? prior?.contextWindow ?? model.contextWindow;
    const maxTokens = setup.maxTokens ?? prior?.maxTokens ?? model.maxTokens;
    const input = setup.imageInput !== undefined
      ? setup.imageInput ? ["text", "image"] as Array<"text" | "image"> : ["text"] as Array<"text" | "image">
      : prior?.input ?? model.input;
    return {
      ...model,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(input !== undefined ? { input: [...input] } : {}),
      ...(setup.reasoning
        ? {
            reasoning: true,
            reasoningEfforts: Object.fromEntries([
              ["off", null],
              ...levels.map((level) => [level, level]),
            ]),
            defaultThinkingLevel,
          }
        : { reasoning: false }),
      ...(compatOpenAI && Object.keys(modelCompat).length > 0 ? { compat: { ...modelCompat } } : {}),
    };
  });
  const displayName = setup.displayName.trim();
  const providerProfile: CustomProviderProfile = {
    ...(displayName ? { displayName } : {}),
    baseUrl,
    protocol: setup.protocol,
    apiKey,
    ...(keyless ? { keyless: true } : {}),
    ...(Object.keys(providerCompat).length > 0 ? { compat: providerCompat } : {}),
    models: mergeCustomProviderModels(existing?.models ?? [], models),
  };
  return {
    provider,
    displayName: displayName || provider,
    levels,
    defaultThinkingLevel,
    providerProfile,
    incomingModels: models,
    manualModelId,
    manualModelSource,
    manualModelResolvedFrom,
    manualModelFallbackReason,
  };
}

function resolveRequestedIds(
  provider: string,
  knownModels: readonly CustomProviderModel[],
  selectedModelIds: readonly string[],
): string[] {
  const known = new Map(knownModels.map((model) => [model.id.toLowerCase(), model.id]));
  const resolved: string[] = [];
  for (const raw of selectedModelIds) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const direct = known.get(trimmed.toLowerCase());
    const bare = normalizeCustomModelId(provider, trimmed);
    const canonical = direct ?? (bare ? known.get(bare.toLowerCase()) : undefined);
    if (!canonical) {
      throw new Error(`Model "${trimmed}" is not a model of provider "${provider}".`);
    }
    if (!resolved.some((id) => id.toLowerCase() === canonical.toLowerCase())) resolved.push(canonical);
  }
  return resolved;
}

function collectProfileNames(
  store: ModelProfileStore,
  provider: string,
  drafts: Array<{ name: string; model: string }>,
): string[] {
  const names: string[] = [];
  const used = new Set<string>();
  for (const draft of drafts) {
    const match = Object.entries(store.profiles).find(([name, profile]) =>
      !used.has(name)
      && profile.model === draft.model
      && profile.providerName?.toLowerCase() === provider.toLowerCase()
      && (name === draft.name || name.startsWith(`${draft.name} `)))
      ?? Object.entries(store.profiles).find(([name, profile]) =>
        !used.has(name)
        && profile.model === draft.model
        && profile.providerName?.toLowerCase() === provider.toLowerCase());
    if (match) {
      used.add(match[0]);
      names.push(match[0]);
    }
  }
  return names;
}

/**
 * Run discovery (or build the manual model definition) without writing to the
 * profile store. Used before the targetModel step so the user can pick a model
 * before provider/profiles are committed in one atomic write.
 */
export async function discoverCustomProviderModelDefs(
  setup: CustomModelSetupState,
  signal?: AbortSignal,
): Promise<{
  provider: string;
  displayName: string;
  models: string[];
  modelDefs: CustomProviderModel[];
}> {
  const resolved = await prepareCustomProviderSave(setup, signal);
  return {
    provider: resolved.provider,
    displayName: resolved.displayName,
    models: resolved.incomingModels.map((model) => model.id),
    modelDefs: resolved.incomingModels.map((model) => ({ ...model })),
  };
}

/**
 * Discover a custom gateway's models (or build its manual model) and save the
 * provider plus profiles in a single atomic profile-store write.
 */
export async function saveDiscoveredCustomProvider(
  setup: CustomModelSetupState,
  options: {
    signal?: AbortSignal;
    selectedModelIds?: string[];
    persistProfiles?: boolean;
  } = {},
): Promise<CustomModelSaveResult> {
  const resolved = await prepareCustomProviderSave(setup, options.signal);
  if (options.signal?.aborted) throw new Error("Model discovery was cancelled.");
  const incomingRefs = resolved.incomingModels.map((model) => `${resolved.provider}/${model.id}`);
  const allProviderRefs = resolved.providerProfile.models.map((model) => `${resolved.provider}/${model.id}`);
  const resolutionMeta = {
    verification: resolved.manualModelSource ?? "discovered" as const,
    ...(resolved.manualModelResolvedFrom
      ? { resolvedModelId: { from: resolved.manualModelResolvedFrom, to: resolved.manualModelId } }
      : {}),
    ...(resolved.manualModelFallbackReason ? { fallbackReason: resolved.manualModelFallbackReason } : {}),
  };

  if (options.persistProfiles === false) {
    await saveCustomProviderWithProfiles(resolved.provider, resolved.providerProfile, [], { activate: false });
    return {
      provider: resolved.provider,
      displayName: resolved.displayName,
      models: incomingRefs,
      levels: setup.reasoning ? resolved.levels : [],
      profileNames: [],
      allModels: allProviderRefs,
      ...resolutionMeta,
    };
  }

  const preferredIds = resolveRequestedIds(
    resolved.provider,
    resolved.providerProfile.models,
    options.selectedModelIds ?? [],
  );
  const orderedIds = preferredIds.length > 0
    ? preferredIds
    : [resolved.incomingModels[0]!.id];
  const selectedModels = orderedIds.map((id) => `${resolved.provider}/${id}`);

  const profileThinkingLevel: ModelThinkingLevel = setup.reasoning
    ? resolved.defaultThinkingLevel
    : "off";
  const drafts = orderedIds.map((id, index) => {
    const preferredDisplay = setup.displayName.trim();
    const baseName = index === 0 && (preferredDisplay || orderedIds.length === 1)
      ? (preferredDisplay || `${resolved.provider}-${id}`)
      : `${resolved.provider}-${id}`;
    return {
      name: baseName || `${resolved.provider}-model`,
      model: `${resolved.provider}/${id}`,
      thinkingLevel: profileThinkingLevel,
    };
  });

  const store = await saveCustomProviderWithProfiles(resolved.provider, resolved.providerProfile, drafts, { activate: true });
  const profileNames = collectProfileNames(store, resolved.provider, drafts);
  const activeProfile = (store.activeProfile && store.profiles[store.activeProfile])
    ? store.activeProfile
    : profileNames[0];
  const activeModel = (activeProfile ? store.profiles[activeProfile]?.model : undefined) ?? drafts[0]!.model;
  const orderedNames = activeProfile
    ? [activeProfile, ...profileNames.filter((name) => name !== activeProfile)]
    : profileNames;
  return {
    provider: resolved.provider,
    displayName: resolved.displayName,
    models: [activeModel],
    selectedModels,
    levels: setup.reasoning ? resolved.levels : [],
    profileNames: orderedNames,
    allModels: allProviderRefs,
    ...resolutionMeta,
  };
}

/** Resolve a targetModel answer (picker value, model id, 1-based index, or "all"). */
export function parseTargetModelChoice(
  setup: CustomModelSetupState,
  value: string,
): { selectedModelIds: string[] } | { error: string } {
  const available = setup.discoveredModels ?? [];
  if (available.length === 0) return { error: "No discovered models are available to choose from." };
  const trimmed = value.trim();
  const ids = available.map((id) => id.trim()).filter(Boolean);
  const provider = setup.provider.trim().toLowerCase();
  const canonicalFor = (input: string): string | undefined => {
    const normalizedInput = input.trim().toLowerCase();
    const direct = ids.find((id) => id.toLowerCase() === normalizedInput);
    if (direct) return direct;
    const fullRef = ids.find((id) => `${provider}/${id}`.toLowerCase() === normalizedInput);
    if (fullRef) return fullRef;
    const normalized = normalizeCustomModelId(provider, input).toLowerCase();
    return ids.find((id) => normalizeCustomModelId(provider, id).toLowerCase() === normalized);
  };
  if (!trimmed) {
    const options = customModelChoiceOptions(setup);
    const option = options[setup.choiceIndex ?? 0] ?? options[0];
    const id = option ? canonicalFor(option.value) : ids[0];
    if (!id) return { error: "No discovered models are available to choose from." };
    return { selectedModelIds: [id] };
  }
  if (trimmed.toLowerCase() === "all") {
    return { selectedModelIds: ids };
  }
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (index < 0 || index >= ids.length) {
      return { error: `Choose a model number between 1 and ${ids.length}, a model id, or "all".` };
    }
    return { selectedModelIds: [ids[index]!] };
  }
  const matched = canonicalFor(trimmed);
  if (!matched) {
    return { error: `Unknown model "${trimmed}". Choose one of the discovered models, a number, or "all".` };
  }
  return { selectedModelIds: [matched] };
}
