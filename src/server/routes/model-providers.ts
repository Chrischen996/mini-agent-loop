/** Model provider management for the Web settings page. */

import type { Express, Request, Response } from "express";
import { discoverCustomProviderModels } from "../../custom-provider-discovery.ts";
import {
  loadProfileStore,
  removeCustomProviderCascade,
  saveProfileStore,
  syncExistingProfilesForCustomProvider,
  upsertCustomProvider,
  validateCustomProvider,
  type CustomProviderModel,
  type CustomProviderProfile,
} from "../../profile-store.ts";

export type ModelProviderRoutesContext = {
  getProviders: () => Record<string, CustomProviderProfile>;
  onProvidersChanged: (providers: Record<string, CustomProviderProfile>) => void;
  storePath?: string;
};

type ProviderPayload = {
  provider?: unknown;
  displayName?: unknown;
  baseUrl?: unknown;
  protocol?: unknown;
  apiKey?: unknown;
  keyless?: unknown;
  models?: unknown;
  compat?: unknown;
};

function providerSummary(provider: string, profile: CustomProviderProfile): Record<string, unknown> {
  return {
    provider,
    displayName: profile.displayName ?? provider,
    baseUrl: profile.baseUrl,
    protocol: profile.protocol,
    keyConfigured: Boolean(profile.apiKey),
    keyless: profile.keyless === true,
    models: profile.models,
    ...(profile.compat ? { compat: profile.compat } : {}),
  };
}

function bodyModelList(value: unknown): CustomProviderModel[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is CustomProviderModel => Boolean(item && typeof item === "object"));
}

function payloadToProfile(
  provider: string,
  body: ProviderPayload,
  existing?: CustomProviderProfile,
): CustomProviderProfile {
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : existing?.baseUrl;
  const protocol = body.protocol === "openai-completions" || body.protocol === "openai-responses" || body.protocol === "anthropic-messages"
    ? body.protocol
    : existing?.protocol;
  const hasBodyKey = typeof body.apiKey === "string" && Boolean(body.apiKey.trim());
  let keyless: boolean;
  let apiKey: string | undefined;
  if (body.keyless === true) {
    keyless = true;
    apiKey = "";
  } else if (body.keyless === false || hasBodyKey) {
    keyless = false;
    apiKey = hasBodyKey ? (body.apiKey as string) : existing?.apiKey;
  } else {
    keyless = existing?.keyless === true;
    apiKey = existing?.apiKey;
  }
  const models = body.models === undefined ? existing?.models : bodyModelList(body.models);
  return validateCustomProvider(provider, {
    ...(typeof body.displayName === "string" ? { displayName: body.displayName } : existing?.displayName ? { displayName: existing.displayName } : {}),
    baseUrl,
    protocol,
    apiKey,
    keyless,
    models,
    compat: body.compat === undefined ? existing?.compat : body.compat,
  });
}

export function registerModelProviderRoutes(
  app: Express,
  context: ModelProviderRoutesContext,
): void {
  app.get("/api/model-providers", (_request, response) => {
    response.json({
      providers: Object.entries(context.getProviders()).map(([provider, profile]) => providerSummary(provider, profile)),
    });
  });

  app.post("/api/model-providers/discover", async (request, response) => {
    const body = (request.body ?? {}) as ProviderPayload;
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
    const protocol = body.protocol === "openai-responses" || body.protocol === "anthropic-messages"
      ? body.protocol
      : "openai-completions";
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const existingKeyless = provider ? context.getProviders()[provider]?.keyless === true : false;
    const keyless = body.keyless === true || (body.keyless === undefined && existingKeyless);
    const apiKey = keyless
      ? ""
      : typeof body.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : provider ? context.getProviders()[provider]?.apiKey ?? "" : "";
    if (!baseUrl) {
      response.status(400).json({ error: "baseUrl is required" });
      return;
    }
    if (!keyless && !apiKey) {
      response.status(400).json({ error: "apiKey is required for model discovery" });
      return;
    }
    try {
      response.json({ models: await discoverCustomProviderModels(baseUrl, protocol, apiKey) });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  const save = async (request: Request, response: Response, providerFromPath?: string): Promise<void> => {
    const body = (request.body ?? {}) as ProviderPayload;
    const requestedProvider = providerFromPath ?? (typeof body.provider === "string" ? body.provider : "");
    const provider = requestedProvider.trim().toLowerCase();
    try {
      const store = await loadProfileStore(context.storePath);
      const existing = store.customProviders?.[provider] ?? context.getProviders()[provider];
      const profile = payloadToProfile(provider, body, existing);
      let updated = upsertCustomProvider(store, provider, profile);
      const savedProvider = updated.customProviders?.[provider] ?? profile;
      updated = syncExistingProfilesForCustomProvider(updated, provider, savedProvider);
      await saveProfileStore(updated, context.storePath);
      context.onProvidersChanged(updated.customProviders ?? {});
      response.status(providerFromPath ? 200 : 201).json(providerSummary(provider, savedProvider));
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  app.post("/api/model-providers", (request, response) => { void save(request, response); });
  app.put("/api/model-providers/:provider", (request, response) => { void save(request, response, request.params.provider); });

  app.delete("/api/model-providers/:provider", async (request, response) => {
    const provider = request.params.provider.trim().toLowerCase();
    try {
      const store = await loadProfileStore(context.storePath);
      const updated = removeCustomProviderCascade(store, provider);
      await saveProfileStore(updated, context.storePath);
      context.onProvidersChanged(updated.customProviders ?? {});
      response.status(204).end();
    } catch (error) {
      response.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

