/**
 * LLM configuration: types, env/profile loading, model switching.
 */
import { modelSupportsMappedLevel } from "../pi-ai/thinking-levels.ts";
import { loadDotEnvFile } from "../env-file.ts";
import {
  applyRelayIfMatched,
  loadRelayRegistryFromEnv,
  type RelayRegistry,
} from "../relay.ts";
import { getActiveProfile, loadProfileStoreSync } from "../profile-store.ts";
import type { CustomProviderProfile, CustomProviderProtocol, ModelProfile } from "../profile-store.ts";
import {
  customProviderModels,
  getAvailableModels,
  modelReference,
  parseImagePolicy,
  resolveModel,
  setPersistedCustomProviderModels,
  type ImagePolicy,
  type LlmGatewayProtocol,
  type ModelCapabilities,
  type ModelRef,
} from "../models.ts";
import type { ToolCallFormat } from "../hermes/types.ts";
import type { Tool } from "../tools/types.ts";
import type { AgentMessage, AssistantMessage } from "../types.ts";
import {
  clampThinkingLevelForModel,
  getDefaultThinkingLevel,
  normalizeThinkingLevelForModel,
  withThinkingLevel,
} from "../think-intensity.ts";
import type { ModelThinkingLevel } from "../pi-ai/types.ts";
import type { CacheRetention } from "../pi-ai/types.ts";
import type { LlmTimeoutPhase } from "./retry.ts";

export { loadDotEnvFile };

// ─── Types ───────────────────────────────────────────────────────────────────

export type LlmConfig = {
  apiKey: string;
  /** When true, omit all authentication headers and never fall back to env keys. */
  keyless?: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  /** Friendly label for UI chrome; routing still uses provider/model. */
  displayName?: string;
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxTokens: number;
  timeoutMs?: number;
  firstResponseTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  piModel?: ModelRef["piModel"];
  reasoning: boolean;
  thinkingLevelMap?: ModelRef["thinkingLevelMap"];
  defaultThinkingLevel?: ModelThinkingLevel;
  /** Provider compatibility flags used by the fallback OpenAI-compatible path. */
  compat?: Record<string, unknown>;
  /** Provider-neutral thinking level for the current model. Optional for legacy callers. */
  thinkingLevel?: ModelThinkingLevel;
  imagePolicy: ImagePolicy;
  /**
   * The wire format used for tool calling.
   * - `"openai"` (default) — standard OpenAI Chat Completions `tool_calls`
   * - `"hermes"` — Hermes XML `<tool_call>` blocks in assistant text
   */
  toolCallFormat: ToolCallFormat;
  /**
   * Optional dynamic API key resolver.  When present, called before every LLM
   * request; the returned value overrides the static `apiKey` field.
   *
   * Use cases:
   * - OAuth / short-lived token refresh
   * - Key-pool round-robin rotation (anti-rate-limit)
   * - Relay / gateway with a different auth scheme than the upstream provider
   */
  getApiKey?: () => string | Promise<string>;
  /**
   * Optional session identifier for providers that support session-based caching.
   * Used to enable prompt caching across multiple requests in the same conversation.
   */
  sessionId?: string;
  /**
   * Prompt cache retention preference. Controls how long cached prompts are retained.
   * - `"none"` — disable caching
   * - `"short"` — standard cache (default)
   * - `"long"` — long-term cache where supported
   */
  cacheRetention?: CacheRetention;
};

export type ChatFn = (
  config: LlmConfig,
  messages: AgentMessage[],
  tools?: Tool[],
) => Promise<AssistantMessage>;

export type ModelSwitchOverrides = {
  baseUrl?: string;
  apiKey?: string;
  /** Force OpenAI-compatible or Anthropic Messages when pointing Claude at a gateway. */
  protocol?: LlmGatewayProtocol;
  /** Reject saved, environment, and current-config API key fallbacks. */
  disallowApiKeyFallback?: boolean;
  /** Endpoint requires no API key. */
  keyless?: boolean;
};

/** Map the persisted profile protocol to the gateway transport accepted by model resolution. */
export function profileProtocolToGatewayProtocol(
  protocol: CustomProviderProtocol | undefined,
): LlmGatewayProtocol | undefined {
  return protocol === "openai-completions" ? "openai-compatible" : protocol;
}

export const DEFAULT_OUTPUT_TOKEN_CAP = 32_768;
const DEFAULT_OUTPUT_CONTEXT_RATIO = 0.25;

export function outputTokenCapFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.MINI_AGENT_OUTPUT_TOKEN_CAP);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_OUTPUT_TOKEN_CAP;
}

/** Resolve the per-request output limit without changing the model catalog capability. */
export function resolveOutputTokenLimit(
  modelMaxTokens: number,
  contextWindow: number,
  requestedMaxTokens?: number,
  outputTokenCap = outputTokenCapFromEnv(),
): number {
  const safeContextWindow = Number.isFinite(contextWindow)
    ? Math.max(2, Math.floor(contextWindow))
    : 2;
  const safeModelMax = Number.isFinite(modelMaxTokens)
    ? Math.max(1, Math.floor(modelMaxTokens))
    : 1;
  const safeOutputCap = Number.isSafeInteger(outputTokenCap) && outputTokenCap > 0
    ? outputTokenCap
    : DEFAULT_OUTPUT_TOKEN_CAP;
  const requested = requestedMaxTokens === undefined
    ? Math.min(safeOutputCap, Math.max(1, Math.floor(safeContextWindow * DEFAULT_OUTPUT_CONTEXT_RATIO)))
    : Number.isFinite(requestedMaxTokens)
      ? Math.max(1, Math.floor(requestedMaxTokens))
      : 1;
  return Math.min(requested, safeModelMax, safeContextWindow - 1);
}

// ─── Timeout / signal utilities ──────────────────────────────────────────────

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

function configuredTimeout(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  if (value === 0) return 0;
  return Number.isFinite(value) && value >= 1_000 ? Math.floor(value) : fallback;
}

/**
 * Resolve the total request timeout.
 *
 * Precedence: explicit config override → per-model catalog value →
 * `MINI_AGENT_REQUEST_TIMEOUT_MS` env → built-in default (120s).
 */
export function requestTimeout(config: LlmConfig): number {
  return config.timeoutMs
    ?? config.piModel?.timeoutMs
    ?? configuredTimeout(process.env.MINI_AGENT_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
}

/**
 * Resolve the first-response timeout.
 *
 * Precedence: explicit config override → per-model catalog value →
 * `MINI_AGENT_FIRST_RESPONSE_TIMEOUT_MS` env → total request timeout.
 */
export function firstResponseTimeout(config: LlmConfig): number {
  return config.firstResponseTimeoutMs
    ?? config.piModel?.firstResponseTimeoutMs
    ?? configuredTimeout(process.env.MINI_AGENT_FIRST_RESPONSE_TIMEOUT_MS, requestTimeout(config));
}

/**
 * Resolve the stream-idle timeout.
 *
 * Precedence: explicit config override → per-model catalog value →
 * `MINI_AGENT_STREAM_IDLE_TIMEOUT_MS` env → built-in default (60s).
 */
export function streamIdleTimeout(config: LlmConfig): number {
  return config.streamIdleTimeoutMs
    ?? config.piModel?.streamIdleTimeoutMs
    ?? configuredTimeout(process.env.MINI_AGENT_STREAM_IDLE_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS);
}

export function timeoutLimitForPhase(
  config: LlmConfig,
  phase: LlmTimeoutPhase | undefined,
): number {
  if (phase === "first_response") return firstResponseTimeout(config);
  if (phase === "stream_idle") return streamIdleTimeout(config);
  return requestTimeout(config);
}

export type RequestSignalOptions = {
  firstResponseTimeoutMs?: number;
  idleTimeoutMs?: number;
};

export function createRequestSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  timeoutPhase: () => LlmTimeoutPhase | undefined;
  elapsedMs: () => number;
  markResponseStarted: () => void;
  markActivity: () => void;
  cleanup: () => void;
};
export function createRequestSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  options: RequestSignalOptions,
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  timeoutPhase: () => LlmTimeoutPhase | undefined;
  elapsedMs: () => number;
  markResponseStarted: () => void;
  markActivity: () => void;
  cleanup: () => void;
};
export function createRequestSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  options: RequestSignalOptions = {},
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  timeoutPhase: () => LlmTimeoutPhase | undefined;
  elapsedMs: () => number;
  markResponseStarted: () => void;
  markActivity: () => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const startedAt = Date.now();
  let phase: LlmTimeoutPhase | undefined;
  let firstResponseTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let responseStarted = false;

  const abortFor = (nextPhase: LlmTimeoutPhase) => {
    if (phase) return;
    phase = nextPhase;
    controller.abort();
  };
  const totalTimer = timeoutMs > 0 ? setTimeout(() => abortFor("total"), timeoutMs) : undefined;
  if (options.firstResponseTimeoutMs !== undefined && options.firstResponseTimeoutMs > 0) {
    firstResponseTimer = setTimeout(
      () => abortFor("first_response"),
      options.firstResponseTimeoutMs,
    );
  }
  const refreshIdleTimer = () => {
    if (options.idleTimeoutMs === undefined || options.idleTimeoutMs <= 0 || !responseStarted || phase) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abortFor("stream_idle"), options.idleTimeoutMs);
  };
  const onAbort = () => controller.abort();
  parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    didTimeout: () => phase !== undefined,
    timeoutPhase: () => phase,
    elapsedMs: () => Date.now() - startedAt,
    markResponseStarted: () => {
      if (phase || responseStarted) return;
      responseStarted = true;
      if (firstResponseTimer !== undefined) clearTimeout(firstResponseTimer);
      refreshIdleTimer();
    },
    markActivity: refreshIdleTimer,
    cleanup: () => {
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      if (firstResponseTimer !== undefined) clearTimeout(firstResponseTimer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

// ─── Environment variable parsers ────────────────────────────────────────────

/** Safely parse MINI_AGENT_CACHE_RETENTION; returns undefined for invalid values. */
function parseCacheRetention(raw: string | undefined): CacheRetention | undefined {
  if (raw === "none" || raw === "short" || raw === "long") return raw;
  return undefined;
}

// ─── Config loaders ──────────────────────────────────────────────────────────

/**
 * Publish the models of persisted custom providers into the model catalog so
 * `resolveModel` / `switchLlmModel` can resolve them by id.
 *
 * Called on every `loadLlmConfigFromEnv` so Web settings edits are picked up by
 * the next config load without a process restart.
 */
function registerPersistedCustomProviders(
  providers: Record<string, CustomProviderProfile> | undefined,
): void {
  setPersistedCustomProviderModels(customProviderModels(providers));
}

export function loadLlmConfigFromEnv(): LlmConfig {
  loadDotEnvFile();
  // ── 1. Active profile (highest precedence) ─────────────────────────────────
  const profileStore = loadProfileStoreSync();
  registerPersistedCustomProviders(profileStore?.customProviders);
  const activeProfile = profileStore ? getActiveProfile(profileStore) : null;

  if (activeProfile) {
    // Profile fully specifies model, baseUrl, and apiKey. An explicit profile
    // protocol overrides URL-shape heuristics when picking the wire format.
    // Explicit protocol values select the wire adapter saved with the profile.
    const profileProtocol = profileProtocolToGatewayProtocol(activeProfile.protocol);
    const resolved = resolveModel(activeProfile.model, activeProfile.baseUrl, profileProtocol);
    const imagePolicy = parseImagePolicy(process.env.IMAGE_POLICY);
    const keyless = activeProfile.keyless === true || resolved.keyless === true;
    const base: LlmConfig = {
      apiKey: keyless ? "" : activeProfile.apiKey,
      ...(keyless ? { keyless: true } : {}),
      provider: resolved.provider,
      ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
      baseUrl: resolved.baseUrl,
      model: resolved.id,
      capabilities: resolved.capabilities,
      contextWindow: resolved.contextWindow,
      maxTokens: resolveOutputTokenLimit(resolved.maxTokens, resolved.contextWindow),
      timeoutMs: activeProfile.timeoutMs ?? resolved.timeoutMs,
      firstResponseTimeoutMs: activeProfile.firstResponseTimeoutMs ?? resolved.firstResponseTimeoutMs,
      streamIdleTimeoutMs: activeProfile.streamIdleTimeoutMs ?? resolved.streamIdleTimeoutMs,
      piModel: resolved.piModel,
      reasoning: resolved.reasoning,
      thinkingLevelMap: resolved.thinkingLevelMap,
      defaultThinkingLevel: resolved.defaultThinkingLevel,
      compat: resolved.compat,
      thinkingLevel: normalizeThinkingLevelForModel(
        resolved.reasoning,
        activeProfile.thinkingLevel ?? resolved.defaultThinkingLevel ?? getDefaultThinkingLevel(),
      ),
      imagePolicy,
      toolCallFormat: resolved.toolCallFormat ?? "openai",
      sessionId: process.env.MINI_AGENT_SESSION_ID,
      cacheRetention: parseCacheRetention(process.env.MINI_AGENT_CACHE_RETENTION),
    };
    const relayRegistry = loadRelayRegistryFromEnv();
    return applyRelayIfMatched({
      ...base,
      thinkingLevel: clampThinkingLevelForModel(base, base.thinkingLevel ?? "off"),
    }, relayRegistry);
  }

  // ── 2. Existing environment-variable / fallback logic ──────────────────────
  const useDeepSeek =
    Boolean(process.env.DEEPSEEK_API_KEY) ||
    /deepseek/i.test(process.env.OPENAI_BASE_URL ?? "") ||
    /deepseek/i.test(process.env.OPENAI_MODEL ?? "");

  const available = getAvailableModels();
  const firstConfigured = available[0];
  const model = process.env.OPENAI_MODEL ||
    (useDeepSeek
      ? "deepseek/deepseek-v4-flash"
      : firstConfigured
        ? `${firstConfigured.provider}/${firstConfigured.id}`
        : "openai/gpt-4o-mini");

  const resolved = resolveModel(model, process.env.OPENAI_BASE_URL);
  const baseUrl = (
    process.env.OPENAI_BASE_URL ||
    resolved.baseUrl ||
    (useDeepSeek ? "https://api.deepseek.com/v1" : "https://api.openai.com/v1")
  ).replace(/\/$/, "");

  const apiKeyNames = [
    ...resolved.apiKeyEnv,
    ...(process.env.OPENAI_BASE_URL ? ["OPENAI_API_KEY"] : []),
  ];
  const apiKey = apiKeyNames
    .map((name) => process.env[name])
    .find((value): value is string => Boolean(value));

  if (!apiKey && !resolved.piModel && !resolved.keyless) {
    throw new Error(
      [
        `Missing API key for model ${resolved.id}.`,
        `Set one of: ${apiKeyNames.join(", ")}.`,
      ].join("\n"),
    );
  }

  const imagePolicy = parseImagePolicy(process.env.IMAGE_POLICY);

  const base: LlmConfig = {
    apiKey: apiKey ?? "",
    provider: resolved.provider,
    ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
    baseUrl,
    model: resolved.id,
    capabilities: resolved.capabilities,
    contextWindow: resolved.contextWindow,
    maxTokens: resolveOutputTokenLimit(resolved.maxTokens, resolved.contextWindow),
    timeoutMs: resolved.timeoutMs,
    firstResponseTimeoutMs: resolved.firstResponseTimeoutMs,
    streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
    piModel: resolved.piModel,
    reasoning: resolved.reasoning,
    thinkingLevelMap: resolved.thinkingLevelMap,
    defaultThinkingLevel: resolved.defaultThinkingLevel,
    compat: resolved.compat,
    thinkingLevel: normalizeThinkingLevelForModel(
      resolved.reasoning,
      resolved.defaultThinkingLevel ?? getDefaultThinkingLevel(),
    ),
    imagePolicy,
    toolCallFormat: resolved.toolCallFormat ?? "openai",
    sessionId: process.env.MINI_AGENT_SESSION_ID,
    cacheRetention: parseCacheRetention(process.env.MINI_AGENT_CACHE_RETENTION),
  };

  // Apply relay from MINI_AGENT_RELAY env var (overrides baseUrl + adds getApiKey)
  const relayRegistry = loadRelayRegistryFromEnv();
  return applyRelayIfMatched({
    ...base,
    thinkingLevel: clampThinkingLevelForModel(base, base.thinkingLevel ?? "off"),
  }, relayRegistry);
}

/** Test helper / explicit config builder. */
export function makeLlmConfig(
  partial: Pick<LlmConfig, "apiKey" | "baseUrl" | "model"> & {
    provider?: string;
    displayName?: string;
    capabilities?: ModelCapabilities;
    contextWindow?: number;
    maxTokens?: number;
    timeoutMs?: number;
    firstResponseTimeoutMs?: number;
    streamIdleTimeoutMs?: number;
    reasoning?: boolean;
    thinkingLevelMap?: ModelRef["thinkingLevelMap"];
    thinkingLevel?: ModelThinkingLevel;
    imagePolicy?: ImagePolicy;
    sessionId?: string;
    cacheRetention?: CacheRetention;
    compat?: Record<string, unknown>;
    keyless?: boolean;
  },
): LlmConfig {
  const resolved = resolveModel(partial.model, partial.baseUrl);
  const keyless = partial.keyless ?? resolved.keyless === true;
  const base: LlmConfig = {
    apiKey: keyless ? "" : partial.apiKey,
    ...(keyless ? { keyless: true } : {}),
    provider: partial.provider ?? resolved.provider,
    ...(partial.displayName ?? resolved.displayName
      ? { displayName: partial.displayName ?? resolved.displayName }
      : {}),
    baseUrl: resolved.baseUrl,
    model: partial.model,
    capabilities: partial.capabilities ?? resolved.capabilities,
    contextWindow: partial.contextWindow ?? resolved.contextWindow,
    maxTokens: resolveOutputTokenLimit(
      resolved.maxTokens,
      partial.contextWindow ?? resolved.contextWindow,
      partial.maxTokens,
    ),
    timeoutMs: partial.timeoutMs ?? resolved.timeoutMs,
    firstResponseTimeoutMs: partial.firstResponseTimeoutMs ?? resolved.firstResponseTimeoutMs,
    streamIdleTimeoutMs: partial.streamIdleTimeoutMs ?? resolved.streamIdleTimeoutMs,
    piModel: resolved.piModel,
    reasoning: partial.reasoning ?? resolved.reasoning,
    thinkingLevelMap: partial.thinkingLevelMap ?? resolved.thinkingLevelMap,
    defaultThinkingLevel: resolved.defaultThinkingLevel,
    compat: partial.compat ?? resolved.compat,
    thinkingLevel: normalizeThinkingLevelForModel(
      partial.reasoning ?? resolved.reasoning,
      partial.thinkingLevel ?? resolved.defaultThinkingLevel ?? getDefaultThinkingLevel(),
    ),
    imagePolicy: partial.imagePolicy ?? "placeholder",
    toolCallFormat: resolved.toolCallFormat ?? "openai",
    sessionId: partial.sessionId,
    cacheRetention: partial.cacheRetention,
  };
  return {
    ...base,
    thinkingLevel: clampThinkingLevelForModel(base, base.thinkingLevel ?? "off"),
  };
}

export function switchLlmModel(
  config: LlmConfig,
  model: ModelRef | string,
  overrides: ModelSwitchOverrides = {},
  relayRegistry?: RelayRegistry,
): LlmConfig {
  const requestedBaseUrl = overrides.baseUrl?.trim().replace(/\/$/, "");
  const requestedApiKey = overrides.apiKey?.trim();
  const explicitBaseUrl = requestedBaseUrl || overrides.protocol ? requestedBaseUrl : undefined;

  const resolved = typeof model === "string"
    ? resolveModel(model, explicitBaseUrl, overrides.protocol)
    : explicitBaseUrl || overrides.protocol
      ? resolveModel(modelReference(model.provider, model.id), explicitBaseUrl, overrides.protocol)
      : model;
  const isKeyless = overrides.keyless === true
    || (typeof model !== "string" && model.keyless === true)
    || resolved.keyless === true;
  const apiKey = resolved.apiKeyEnv
    .map((name) => process.env[name])
    .find((value): value is string => Boolean(value));

  // If no env var key found but the new model targets the same base URL as the
  // current config, reuse the existing API key. This covers the case where
  // DeepSeek (or any provider) is configured via OPENAI_API_KEY + OPENAI_BASE_URL
  // rather than the provider-specific env var name.
  // An inline key (persisted custom provider) takes precedence over both: the
  // provider owns its secret, so inheriting an unrelated key would send the
  // request to the wrong endpoint.
  const sameBaseUrlKeyFallback =
    resolved.baseUrl === config.baseUrl &&
    (explicitBaseUrl === undefined || explicitBaseUrl === resolved.baseUrl)
      ? config.apiKey
      : undefined;
  const effectiveApiKey = overrides.disallowApiKeyFallback
    ? requestedApiKey
    : requestedApiKey
      || resolved.apiKey
      || apiKey
      || sameBaseUrlKeyFallback;

  if (!isKeyless && !effectiveApiKey && !resolved.piModel) {
    throw new Error(
      `Missing API key for model ${resolved.id}. Set one of: ${resolved.apiKeyEnv.join(", ")}.`,
    );
  }
  const { keyless: _previousKeyless, ...inheritedConfig } = config;
  // Adopt the target model's catalog timeout overrides. Explicitly clear any
  // inherited values so switching away from a slow-thinking model back to a
  // normal one does not keep its longer deadlines.
  const next: LlmConfig = {
    ...inheritedConfig,
    apiKey: isKeyless ? "" : (effectiveApiKey ?? ""),
    ...(isKeyless ? { keyless: true } : {}),
    // Clear any inherited getApiKey — the new model may need a different resolver
    getApiKey: undefined,
    provider: resolved.provider,
    // Do not inherit the previous provider's friendly label when switching
    // away from a custom model.
    displayName: resolved.displayName,
    baseUrl: resolved.baseUrl,
    model: resolved.id,
    capabilities: resolved.capabilities,
    contextWindow: resolved.contextWindow,
    maxTokens: resolveOutputTokenLimit(resolved.maxTokens, resolved.contextWindow),
    piModel: resolved.piModel,
    reasoning: resolved.reasoning,
    thinkingLevelMap: resolved.thinkingLevelMap,
    defaultThinkingLevel: resolved.defaultThinkingLevel,
    compat: resolved.compat,
    thinkingLevel: normalizeThinkingLevelForModel(
      resolved.reasoning,
      config.reasoning && config.thinkingLevel && (!resolved.thinkingLevelMap || modelSupportsMappedLevel(resolved.reasoning, resolved.thinkingLevelMap, config.thinkingLevel))
        ? config.thinkingLevel
        : resolved.defaultThinkingLevel ?? getDefaultThinkingLevel(),
    ),
    toolCallFormat: resolved.toolCallFormat ?? "openai",
    // Inherit sessionId and cacheRetention from current config or env
    sessionId: config.sessionId ?? process.env.MINI_AGENT_SESSION_ID,
    cacheRetention: config.cacheRetention ?? parseCacheRetention(process.env.MINI_AGENT_CACHE_RETENTION),
    timeoutMs: resolved.timeoutMs,
    firstResponseTimeoutMs: resolved.firstResponseTimeoutMs,
    streamIdleTimeoutMs: resolved.streamIdleTimeoutMs,
  };

  // Apply relay for the new model if a registry is provided
  const clampedNext = {
    ...next,
    thinkingLevel: clampThinkingLevelForModel(next, next.thinkingLevel ?? "off"),
  };
  if (relayRegistry && relayRegistry.length > 0) {
    return applyRelayIfMatched(clampedNext, relayRegistry);
  }
  return clampedNext;
}

/** Switch to a persisted profile while preserving its transport and request settings. */
export function buildLlmConfigFromProfile(parent: LlmConfig, profile: ModelProfile): LlmConfig {
  const store = loadProfileStoreSync();
  const linkedProvider = profile.providerName ? store?.customProviders?.[profile.providerName] : undefined;
  const keyless = linkedProvider ? linkedProvider.keyless === true : profile.keyless === true;
  const baseUrl = linkedProvider?.baseUrl ?? profile.baseUrl;
  const protocolValue = linkedProvider?.protocol ?? profile.protocol;
  const protocol = profileProtocolToGatewayProtocol(protocolValue);
  const switched = switchLlmModel(parent, profile.model, {
    baseUrl,
    apiKey: keyless ? "" : (linkedProvider?.apiKey ?? profile.apiKey),
    ...(keyless ? { keyless: true } : {}),
    ...(protocol ? { protocol } : {}),
  });
  const configured: LlmConfig = {
    ...switched,
    timeoutMs: profile.timeoutMs ?? switched.timeoutMs,
    firstResponseTimeoutMs: profile.firstResponseTimeoutMs ?? switched.firstResponseTimeoutMs,
    streamIdleTimeoutMs: profile.streamIdleTimeoutMs ?? switched.streamIdleTimeoutMs,
  };
  return profile.thinkingLevel !== undefined
    ? withThinkingLevel(configured, profile.thinkingLevel)
    : configured;
}

/**
 * Resolve the effective API key for a request.
 * Calls `getApiKey()` when present, otherwise falls back to the static `apiKey`.
 * This is the single authoritative place all request paths should call.
 */
export async function resolveEffectiveApiKey(config: LlmConfig): Promise<string> {
  if (config.getApiKey) {
    return await config.getApiKey();
  }
  return config.apiKey;
}
