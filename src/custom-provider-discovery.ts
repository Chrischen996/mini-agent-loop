import type {
  CustomProviderModel,
  CustomProviderProtocol,
} from "./profile-store.ts";

const MAX_DISCOVERY_PAGES = 10;
const MAX_DISCOVERY_MODELS = 500;

export class ModelDiscoveryError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ModelDiscoveryError";
    this.status = status;
  }
}

function scaledTokenCount(raw: string, unit: string | undefined): number | undefined {
  const parsed = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  const normalizedUnit = unit?.toUpperCase();
  const multiplier = normalizedUnit === "M" ? 1_000_000 : normalizedUnit === "K" ? 1_000 : 1;
  const value = Math.round(parsed * multiplier);
  return value > 0 && value <= 10_000_000 ? value : undefined;
}

function contextWindowFromDescription(description: string | undefined): number | undefined {
  if (!description) return undefined;
  const match = description.match(
    /(\d[\d,]*(?:\.\d+)?)\s*(M|K)?(?:\s*-?\s*token[s]?)?\s*(?:-\s*)?context(?:\s+window)?/i,
  );
  return match ? scaledTokenCount(match[1]!, match[2]) : undefined;
}

function maxTokensFromDescription(description: string | undefined): number | undefined {
  if (!description) return undefined;
  const match = description.match(
    /up to\s+(\d[\d,]*(?:\.\d+)?)\s*(M|K)?\s*(?:output\s+)?tokens/i,
  );
  return match ? scaledTokenCount(match[1]!, match[2]) : undefined;
}

function inputFromDescription(description: string | undefined): Array<"text" | "image"> | undefined {
  if (!description) return undefined;
  const acceptsImage = /text\s*\+\s*image|image\s+input|accepts?[^.]*\bimage\b/i.test(description)
    && !/\b(?:does not|doesn't|not|without)\s+accept[^.]*\bimage\b/i.test(description);
  return acceptsImage ? ["text", "image"] : undefined;
}

function supportedReasoning(item: Record<string, unknown>): boolean {
  const parameters = item.supported_parameters;
  if (!Array.isArray(parameters)) return false;
  return parameters.some((value) => typeof value === "string" && [
    "reasoning",
    "reasoning_effort",
    "include_reasoning",
    "thinking",
  ].includes(value.toLowerCase()));
}

/** Discover model ids from an OpenAI-compatible or Anthropic provider endpoint. */
export async function discoverCustomProviderModels(
  baseUrl: string,
  protocol: CustomProviderProtocol,
  apiKey: string,
  signal?: AbortSignal,
  options: { timeoutMs?: number } = {},
): Promise<CustomProviderModel[]> {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("baseUrl must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("baseUrl must use http or https");
  }
  if (signal?.aborted) throw new Error("Model discovery was cancelled.");
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  signal?.addEventListener("abort", abortFromCaller, { once: true });
  let timedOut = false;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const seen = new Set<string>();
    const models: CustomProviderModel[] = [];
    let afterId: string | undefined;
    const numberField = (...candidates: unknown[]): number | undefined => {
      for (const candidate of candidates) {
        if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) return candidate;
      }
      return undefined;
    };
    for (let page = 0; page < MAX_DISCOVERY_PAGES && models.length < MAX_DISCOVERY_MODELS; page += 1) {
      const response = await fetch(discoveryUrl(baseUrl, protocol, afterId), {
        headers: discoveryHeaders(protocol, apiKey),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        throw new ModelDiscoveryError(`Model discovery failed with HTTP ${response.status}`, response.status);
      }
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > 1_000_000) {
        throw new Error("Model discovery response is too large");
      }
      const text = await readResponseText(response, 1_000_000);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("Model discovery returned invalid JSON");
      }
      const listing = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
      const data = listing?.data;
      const modelMap = listing?.models;
      const values: Array<{ key?: string; item: Record<string, unknown> }> = Array.isArray(data)
        ? data.flatMap((value) => value && typeof value === "object" && !Array.isArray(value)
          ? [{ item: value as Record<string, unknown> }]
          : [])
        : Array.isArray(modelMap)
          ? modelMap.flatMap((value) => value && typeof value === "object" && !Array.isArray(value)
            ? [{ item: value as Record<string, unknown> }]
            : [])
          : modelMap && typeof modelMap === "object"
            ? Object.entries(modelMap).flatMap(([key, value]) => value && typeof value === "object" && !Array.isArray(value)
              ? [{ key, item: value as Record<string, unknown> }]
              : [])
            : [];
      if (values.length === 0 && !Array.isArray(data) && !Array.isArray(modelMap) && !(modelMap && typeof modelMap === "object")) {
        throw new Error("Model discovery response did not contain a data array or models object");
      }
      const pageModels: CustomProviderModel[] = [];
      for (const { key, item } of values) {
        const id = (typeof key === "string" && key.trim() ? key : typeof item.id === "string" ? item.id : "").trim();
        if (!id || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        const name = typeof item.name === "string"
          ? item.name.trim()
          : typeof item.display_name === "string"
            ? item.display_name.trim()
            : typeof item.displayName === "string" ? item.displayName.trim() : undefined;
        const description = typeof item.description === "string" ? item.description : undefined;
        const limit = item.limit && typeof item.limit === "object" && !Array.isArray(item.limit)
          ? item.limit as Record<string, unknown>
          : undefined;
        const topProvider = item.top_provider && typeof item.top_provider === "object" && !Array.isArray(item.top_provider)
          ? item.top_provider as Record<string, unknown>
          : undefined;
        const architecture = item.architecture && typeof item.architecture === "object" && !Array.isArray(item.architecture)
          ? item.architecture as Record<string, unknown>
          : undefined;
        const contextWindow = numberField(
          item.contextWindow,
          item.context_window,
          item.context_length,
          item.max_input_tokens,
          limit?.context,
          topProvider?.context_length,
        ) ?? contextWindowFromDescription(description);
        const maxTokens = numberField(
          item.maxTokens,
          item.max_tokens,
          item.max_completion_tokens,
          item.max_output_tokens,
          item.maxOutputTokens,
          limit?.output,
          topProvider?.max_completion_tokens,
        ) ?? maxTokensFromDescription(description);
        const rawInput = Array.isArray(item.input)
          ? item.input.filter((value): value is "text" | "image" => value === "text" || value === "image")
          : Array.isArray(item.input_modalities)
            ? item.input_modalities.filter((value): value is "text" | "image" => value === "text" || value === "image")
            : Array.isArray(architecture?.input_modalities)
              ? architecture.input_modalities.filter((value): value is "text" | "image" => value === "text" || value === "image")
              : undefined;
        const input = rawInput && rawInput.length > 0
          ? [
              ...(rawInput.includes("text") ? ["text" as const] : []),
              ...(rawInput.includes("image") ? ["image" as const] : []),
            ]
          : inputFromDescription(description);
        const reasoning = supportedReasoning(item);
        pageModels.push({
          id,
          name: name || id,
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxTokens ? { maxTokens } : {}),
          ...(input && input.length > 0 ? { input } : {}),
          ...(reasoning ? { reasoning: true } : {}),
        });
        if (models.length + pageModels.length >= MAX_DISCOVERY_MODELS) break;
      }
      models.push(...pageModels);
      if (protocol !== "anthropic-messages" || listing?.has_more !== true || models.length >= MAX_DISCOVERY_MODELS) break;
      const nextCursor = typeof listing.last_id === "string" && listing.last_id.trim()
        ? listing.last_id.trim()
        : pageModels.at(-1)?.id;
      if (!nextCursor || nextCursor === afterId) break;
      afterId = nextCursor;
    }
    return models;
  } catch (error) {
    if (timedOut) {
      const seconds = Math.round(timeoutMs / 100) / 10;
      throw new Error(`Model discovery timed out after ${seconds} seconds.`);
    }
    if (signal?.aborted) throw new Error("Model discovery was cancelled.");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortFromCaller);
  }
}

async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new Error("Model discovery response is too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function discoveryUrl(baseUrl: string, protocol: CustomProviderProtocol, afterId?: string): string {
  const normalized = baseUrl.trim().replace(/\/$/, "");
  const url = new URL(
    protocol === "anthropic-messages" && !/\/v1$/i.test(normalized)
      ? `${normalized}/v1/models`
      : `${normalized}/models`,
  );
  if (afterId) url.searchParams.set("after_id", afterId);
  return url.toString();
}

function discoveryHeaders(protocol: CustomProviderProtocol, apiKey: string): Record<string, string> {
  const trimmedKey = apiKey.trim();
  return protocol === "anthropic-messages"
    ? {
        ...(trimmedKey ? { "x-api-key": trimmedKey } : {}),
        "anthropic-version": "2023-06-01",
        accept: "application/json",
      }
    : {
        ...(trimmedKey ? { authorization: `Bearer ${trimmedKey}` } : {}),
        accept: "application/json",
      };
}
