import {
  discoverCustomProviderModels,
  ModelDiscoveryError,
} from "../../../custom-provider-discovery.ts";
import type {
  CustomProviderModel,
  CustomProviderProtocol,
} from "../../../profile-store.ts";

const MANUAL_MODEL_LOOKUP_TIMEOUT_MS = 5_000;
const MAX_SUGGESTIONS = 5;

export type ManualModelInput = {
  provider: string;
  baseUrl: string;
  protocol: CustomProviderProtocol;
  apiKey: string;
  keyless?: boolean;
  modelId: string;
};

export type ManualModelResolution =
  | {
      ok: true;
      model: CustomProviderModel;
      source: "gateway" | "manual-fallback";
      /** Original input when the gateway id differed (namespace prefix or case). */
      resolvedFrom?: string;
      /** Why the gateway list could not be consulted, when it was skipped. */
      fallbackReason?: string;
    }
  | { ok: false; error: string };

/** Accept the picker-style provider/model reference without duplicating its provider. */
export function normalizeCustomModelId(provider: string, value: string): string {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmed = value.trim();
  const prefix = `${normalizedProvider}/`;
  return trimmed.toLowerCase().startsWith(prefix)
    ? trimmed.slice(prefix.length)
    : trimmed;
}

function editDistance(left: string, right: string): number {
  if (left === right) return 0;
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitution = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(
        previous[rightIndex]! + 1,
        current[rightIndex - 1]! + 1,
        previous[rightIndex - 1]! + substitution,
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

function basename(modelId: string): string {
  return modelId.toLowerCase().split("/").pop() ?? modelId.toLowerCase();
}

/** Rank close gateway ids for an unlisted manual model id. */
export function rankManualModelSuggestions(
  requested: string,
  models: readonly CustomProviderModel[],
  limit = MAX_SUGGESTIONS,
): string[] {
  const needle = requested.trim().toLowerCase();
  if (!needle) return [];
  const needleBase = basename(needle);
  const scored: Array<{ id: string; score: number }> = [];
  for (const model of models) {
    const id = model.id.toLowerCase();
    const base = basename(id);
    let score: number | undefined;
    if (id.endsWith(`/${needle}`) || base === needleBase) score = 0;
    else if (id.includes(needle) || needle.includes(id)) score = 1;
    else if (base.includes(needleBase) || needleBase.includes(base)) score = 2;
    else {
      const distance = editDistance(base, needleBase);
      const threshold = Math.max(2, Math.floor(Math.max(base.length, needleBase.length) * 0.35));
      if (distance <= threshold) score = 3 + distance;
    }
    if (score !== undefined) scored.push({ id: model.id, score });
  }
  const seen = new Set<string>();
  return scored
    .sort((left, right) => left.score - right.score || left.id.length - right.id.length || left.id.localeCompare(right.id))
    .flatMap(({ id }) => {
      const key = id.toLowerCase();
      if (seen.has(key)) return [];
      seen.add(key);
      return [id];
    })
    .slice(0, limit);
}

/**
 * Resolve a manually entered model id against the gateway's `/models` list.
 *
 * Exact matches (including a pasted `provider/model` reference) reuse the
 * gateway's canonical id and metadata. A single basename match is corrected to
 * the gateway's namespaced id (e.g. bare `deepseek-v4.1-flash-1214-free` ->
 * `deepseek/deepseek-v4.1-flash-1214-free`). Ambiguous or unlisted ids return
 * an actionable error. Gateways without `/models` fall back to the legacy
 * manual id behavior, while a leading `!` skips lookup and saves verbatim.
 */
export async function resolveManualModelId(
  input: ManualModelInput,
  signal?: AbortSignal,
): Promise<ManualModelResolution> {
  const rawInput = input.modelId.trim();
  const forceVerbatim = rawInput.startsWith("!");
  const requested = (forceVerbatim ? rawInput.slice(1) : rawInput).trim();
  if (!requested) {
    return { ok: false, error: "Model id must not be empty after '!'." };
  }
  if (/\s/.test(requested)) {
    return { ok: false, error: "Model id must not contain whitespace." };
  }
  if (forceVerbatim) {
    return {
      ok: true,
      model: { id: requested, name: requested },
      source: "manual-fallback",
      fallbackReason: "saved verbatim with '!'",
    };
  }

  const provider = input.provider.trim().toLowerCase();
  const normalizedFallback = normalizeCustomModelId(provider, requested);
  let models: CustomProviderModel[];
  try {
    models = await discoverCustomProviderModels(
      input.baseUrl,
      input.protocol,
      input.keyless ? "" : input.apiKey.trim(),
      signal,
      { timeoutMs: MANUAL_MODEL_LOOKUP_TIMEOUT_MS },
    );
  } catch (error) {
    if (signal?.aborted) throw new Error("Model discovery was cancelled.");
    const fallbackReason = error instanceof ModelDiscoveryError && error.status
      ? `HTTP ${error.status}`
      : error instanceof Error ? error.message : String(error);
    return {
      ok: true,
      model: { id: normalizedFallback, name: normalizedFallback },
      source: "manual-fallback",
      fallbackReason,
    };
  }

  if (models.length === 0) {
    return {
      ok: true,
      model: { id: normalizedFallback, name: normalizedFallback },
      source: "manual-fallback",
      fallbackReason: "gateway listed no models",
    };
  }

  const requestedLower = requested.toLowerCase();
  const fallbackLower = normalizedFallback.toLowerCase();
  const exact = models.find((model) => model.id.toLowerCase() === requestedLower)
    ?? (fallbackLower !== requestedLower
      ? models.find((model) => model.id.toLowerCase() === fallbackLower)
      : undefined);
  if (exact) {
    return {
      ok: true,
      model: { ...exact },
      source: "gateway",
      ...(exact.id !== requested ? { resolvedFrom: requested } : {}),
    };
  }

  const requestedBase = basename(requestedLower);
  const fallbackBase = basename(fallbackLower);
  const candidates = [...new Map(models
    .filter((model) => {
      const candidateBase = basename(model.id);
      return candidateBase === requestedBase || candidateBase === fallbackBase;
    })
    .map((model) => [model.id.toLowerCase(), model])).values()];
  if (candidates.length === 1) {
    return {
      ok: true,
      model: { ...candidates[0]! },
      source: "gateway",
      resolvedFrom: requested,
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      error: `Model "${requested}" matches multiple gateway models: ${candidates.slice(0, MAX_SUGGESTIONS).map((model) => model.id).join(", ")}. Enter the full gateway model id.`,
    };
  }

  const baseMessage = `Model "${requested}" was not listed by this gateway's /models (${models.length} models).`;
  const suggestions = rankManualModelSuggestions(requested, models);
  if (suggestions.length > 0) {
    return {
      ok: false,
      error: `${baseMessage} Did you mean: ${suggestions.join(", ")}? Re-enter the model id, leave it blank to choose from /models, or prefix with "!" to save it verbatim.`,
    };
  }
  return {
    ok: false,
    error: `${baseMessage} Check the model id or namespace prefix (for example deepseek/...), leave the field blank to choose from /models, or prefix with "!" to save it verbatim.`,
  };
}
