import type {
  CustomProviderModel,
  CustomProviderProtocol,
} from "./profile-store.ts";

const MAX_DISCOVERY_PAGES = 10;
const MAX_DISCOVERY_MODELS = 500;

/** Discover model ids from an OpenAI-compatible or Anthropic provider endpoint. */
export async function discoverCustomProviderModels(
  baseUrl: string,
  protocol: CustomProviderProtocol,
  apiKey: string,
  signal?: AbortSignal,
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
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10_000);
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
      if (!response.ok) throw new Error(`Model discovery failed with HTTP ${response.status}`);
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
        );
        const maxTokens = numberField(item.maxTokens, item.max_tokens, item.max_output_tokens, item.maxOutputTokens, limit?.output, topProvider?.max_completion_tokens);
        const input = Array.isArray(item.input)
          ? item.input.filter((value): value is "text" | "image" => value === "text" || value === "image")
          : Array.isArray(item.input_modalities)
            ? item.input_modalities.filter((value): value is "text" | "image" => value === "text" || value === "image")
            : Array.isArray(architecture?.input_modalities)
              ? architecture.input_modalities.filter((value): value is "text" | "image" => value === "text" || value === "image")
              : undefined;
        pageModels.push({
          id,
          name: name || id,
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxTokens ? { maxTokens } : {}),
          ...(input && input.length > 0 ? { input: [...new Set(input)] } : {}),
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
    if (timedOut) throw new Error("Model discovery timed out after 10 seconds.");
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
