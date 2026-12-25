import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import request from "supertest";
import type { ModelProfileStore } from "../src/profile-store.ts";
import { loadProfileStore, saveProfileStore } from "../src/profile-store.ts";
import { createAgentServer } from "../src/server.ts";
import { makeLlmConfig } from "../src/llm/index.ts";

const llm = makeLlmConfig({
  apiKey: "default-key",
  baseUrl: "http://localhost/v1",
  model: "faux",
});

const tempRoots: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createTestServer(initialStore?: Partial<ModelProfileStore>) {
  const root = await mkdtemp(path.join(tmpdir(), "mini-agent-custom-provider-sync-"));
  tempRoots.push(root);
  const modelConfigPath = path.join(root, "models.json");
  if (initialStore) {
    await saveProfileStore(
      { version: 1, activeProfile: null, profiles: {}, ...initialStore },
      modelConfigPath,
    );
  }
  const app = createAgentServer({
    llm,
    tools: [],
    workspace: root,
    dataDir: path.join(root, "data"),
    modelConfigPath,
  });
  return { app, modelConfigPath };
}

describe("keyless custom providers over Web API", () => {
  it("saves a keyless provider, discovers models without auth headers, and keeps non-keyless safe defaults", async () => {
    const { app, modelConfigPath } = await createTestServer();
    const models = [{ id: "local-chat", name: "Local Chat" }];

    const saved = await request(app)
      .post("/api/model-providers")
      .send({
        provider: "local-gateway",
        baseUrl: "http://127.0.0.1:11434/v1",
        protocol: "openai-completions",
        keyless: true,
        models,
      });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.keyConfigured, false);
    assert.equal(saved.body.keyless, true);
    assert.doesNotMatch(saved.text, /apiKey"\s*:\s*"[^"]+"/);

    const store = await loadProfileStore(modelConfigPath);
    assert.deepEqual(store.customProviders?.["local-gateway"], {
      baseUrl: "http://127.0.0.1:11434/v1",
      protocol: "openai-completions",
      apiKey: "",
      keyless: true,
      models: [
        { id: "local-chat", name: "Local Chat", contextWindow: 128000, maxTokens: 16384, input: ["text"], tools: true, reasoning: false },
      ],
    });

    const listed = await request(app).get("/api/model-providers");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.providers[0].keyless, true);
    assert.equal(listed.body.providers[0].keyConfigured, false);

    const catalog = await request(app).get("/api/models");
    assert.ok(
      catalog.body.models.some((model: { qualifiedId: string }) => model.qualifiedId === "local-gateway/local-chat"),
    );

    const seenHeaders: Headers[] = [];
    globalThis.fetch = (async (_input, init) => {
      seenHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ data: [{ id: "local-chat" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const discoveredExplicit = await request(app)
      .post("/api/model-providers/discover")
      .send({
        provider: "local-gateway",
        baseUrl: "http://127.0.0.1:11434/v1",
        protocol: "openai-completions",
        keyless: true,
      });
    assert.equal(discoveredExplicit.status, 200);
    assert.deepEqual(discoveredExplicit.body, { models: [{ id: "local-chat", name: "local-chat" }] });

    // Existing keyless provider implies keyless discovery even without body.keyless.
    const discoveredInherited = await request(app)
      .post("/api/model-providers/discover")
      .send({
        provider: "local-gateway",
        baseUrl: "http://127.0.0.1:11434/v1",
        protocol: "anthropic-messages",
      });
    assert.equal(discoveredInherited.status, 200);

    assert.equal(seenHeaders.length, 2);
    for (const headers of seenHeaders) {
      assert.equal(headers.get("authorization"), null);
      assert.equal(headers.get("x-api-key"), null);
    }
    assert.equal(seenHeaders[1].get("anthropic-version"), "2023-06-01");

    // Omitting both keyless and apiKey on a new provider is still rejected.
    const missingKeyProvider = await request(app)
      .post("/api/model-providers")
      .send({
        provider: "unauthenticated-new",
        baseUrl: "http://127.0.0.1:11434/v1",
        protocol: "openai-completions",
        models,
      });
    assert.equal(missingKeyProvider.status, 400);
    assert.match(missingKeyProvider.body.error, /apiKey must be a non-empty string/);

    const missingKeyDiscovery = await request(app)
      .post("/api/model-providers/discover")
      .send({
        baseUrl: "http://127.0.0.1:11434/v1",
        protocol: "openai-completions",
      });
    assert.equal(missingKeyDiscovery.status, 400);
    assert.equal(missingKeyDiscovery.body.error, "apiKey is required for model discovery");
  });

  it("turning off keyless without a key is rejected, while supplying a new key clears keyless", async () => {
    const { app, modelConfigPath } = await createTestServer();
    const created = await request(app)
      .post("/api/model-providers")
      .send({
        provider: "local-toggle",
        baseUrl: "http://127.0.0.1:1234/v1",
        protocol: "openai-completions",
        keyless: true,
        models: [{ id: "m1" }],
      });
    assert.equal(created.status, 201);

    const rejected = await request(app)
      .put("/api/model-providers/local-toggle")
      .send({ keyless: false });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /apiKey must be a non-empty string/);

    const updated = await request(app)
      .put("/api/model-providers/local-toggle")
      .send({ apiKey: "now-secret" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.keyless, false);
    assert.equal(updated.body.keyConfigured, true);

    const store = await loadProfileStore(modelConfigPath);
    const profile = store.customProviders?.["local-toggle"];
    assert.equal(profile?.keyless, undefined);
    assert.equal(profile?.apiKey, "now-secret");
  });
});

describe("Web custom provider edits sync TUI-linked profiles", () => {
  it("PUT syncs baseUrl/apiKey/protocol/keyless into linked profiles in a single persisted store", async () => {
    const initialProfiles: ModelProfileStore["profiles"] = {
      "wizard-linked": {
        model: "local-sync/alpha",
        baseUrl: "http://old-base.example/v1",
        apiKey: "",
        keyless: true,
        providerName: "local-sync",
        protocol: "openai-completions",
        thinkingLevel: "medium",
      },
      "manual-unrelated": {
        model: "local-sync/alpha",
        baseUrl: "https://manual.example/v1",
        apiKey: "manual-key",
      },
    };
    const { app, modelConfigPath } = await createTestServer({
      activeProfile: "wizard-linked",
      profiles: initialProfiles,
      customProviders: {
        "local-sync": {
          baseUrl: "http://old-base.example/v1",
          protocol: "openai-completions",
          apiKey: "",
          keyless: true,
          models: [{ id: "alpha" }],
        },
      },
      subagentRoles: { researcher: "wizard-linked", coder: "manual-unrelated" },
    });

    const updated = await request(app)
      .put("/api/model-providers/local-sync")
      .send({
        baseUrl: "https://new-base.example/v1/",
        apiKey: "new-provider-key",
        protocol: "openai-responses",
        keyless: false,
      });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.keyless, false);
    assert.equal(updated.body.keyConfigured, true);

    const store = await loadProfileStore(modelConfigPath);
    const linked = store.profiles["wizard-linked"];
    assert.ok(linked);
    assert.equal(linked.baseUrl, "https://new-base.example/v1");
    assert.equal(linked.apiKey, "new-provider-key");
    assert.equal(linked.protocol, "openai-responses");
    assert.equal(linked.keyless, undefined);
    assert.equal(linked.providerName, "local-sync");
    assert.equal(linked.thinkingLevel, "medium");
    assert.equal(linked.model, "local-sync/alpha");

    // Unrelated profile without providerName is left untouched even if model id matches.
    assert.deepEqual(store.profiles["manual-unrelated"], initialProfiles["manual-unrelated"]);
    assert.equal(store.activeProfile, "wizard-linked");
    assert.deepEqual(store.subagentRoles, { researcher: "wizard-linked", coder: "manual-unrelated" });

    // Switching the other direction (normal -> keyless) also clears apiKey and sets keyless on linked profiles.
    const backToKeyless = await request(app)
      .post("/api/model-providers")
      .send({
        provider: "local-sync",
        keyless: true,
      });
    assert.equal(backToKeyless.status, 201);
    assert.equal(backToKeyless.body.keyless, true);
    assert.equal(backToKeyless.body.keyConfigured, false);

    const afterKeyless = await loadProfileStore(modelConfigPath);
    const syncedKeyless = afterKeyless.profiles["wizard-linked"];
    assert.ok(syncedKeyless);
    assert.equal(syncedKeyless.apiKey, "");
    assert.equal(syncedKeyless.keyless, true);
    assert.equal(syncedKeyless.baseUrl, "https://new-base.example/v1");
  });

  it("DELETE removes provider and linked profiles, repoints activeProfile and clears dangling subagentRoles", async () => {
    const { app, modelConfigPath } = await createTestServer({
      activeProfile: "linked-a",
      profiles: {
        "linked-a": {
          model: "doomed-provider/one",
          baseUrl: "http://doomed.example/v1",
          apiKey: "secret-a",
          providerName: "doomed-provider",
        },
        "linked-b": {
          model: "doomed-provider/two",
          baseUrl: "http://doomed.example/v1",
          apiKey: "secret-b",
          providerName: "doomed-provider",
        },
        "keep-me": {
          model: "openai/gpt-4o-mini",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "keep-secret",
        },
      },
      customProviders: {
        "doomed-provider": {
          baseUrl: "http://doomed.example/v1",
          protocol: "openai-completions",
          apiKey: "provider-secret",
          models: [{ id: "one" }, { id: "two" }],
        },
        "other-provider": {
          baseUrl: "http://other.example/v1",
          protocol: "openai-completions",
          apiKey: "other-secret",
          models: [{ id: "other" }],
        },
      },
      subagentRoles: {
        researcher: "linked-a",
        coder: "linked-b",
        reviewer: "keep-me",
      },
    });

    const deleted = await request(app).delete("/api/model-providers/doomed-provider");
    assert.equal(deleted.status, 204);

    const store = await loadProfileStore(modelConfigPath);
    assert.equal(store.customProviders?.["doomed-provider"], undefined);
    assert.ok(store.customProviders?.["other-provider"]);
    assert.equal(store.profiles["linked-a"], undefined);
    assert.equal(store.profiles["linked-b"], undefined);
    assert.deepEqual(store.profiles["keep-me"], {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "keep-secret",
    });
    assert.equal(store.activeProfile, "keep-me");
    assert.deepEqual(store.subagentRoles, { reviewer: "keep-me" });
    assert.doesNotMatch(JSON.stringify(store), /secret-a|secret-b|provider-secret/);

    const catalog = await request(app).get("/api/models");
    assert.equal(
      catalog.body.models.some((model: { qualifiedId: string }) => model.qualifiedId.startsWith("doomed-provider/")),
      false,
    );

    // Deleting a non-existent provider returns 404 and leaves the store unchanged.
    const missing = await request(app).delete("/api/model-providers/doomed-provider");
    assert.equal(missing.status, 404);
    const afterMissing = await loadProfileStore(modelConfigPath);
    assert.deepEqual(afterMissing, store);
  });

  it("DELETE sets activeProfile to null when every profile belonged to the removed provider", async () => {
    const { app, modelConfigPath } = await createTestServer({
      activeProfile: "only-linked",
      profiles: {
        "only-linked": {
          model: "solo-provider/one",
          baseUrl: "http://solo.example/v1",
          apiKey: "solo-key",
          providerName: "solo-provider",
        },
      },
      customProviders: {
        "solo-provider": {
          baseUrl: "http://solo.example/v1",
          protocol: "openai-completions",
          apiKey: "solo-key",
          models: [{ id: "one" }],
        },
      },
      subagentRoles: { researcher: "only-linked" },
    });

    const deleted = await request(app).delete("/api/model-providers/solo-provider");
    assert.equal(deleted.status, 204);

    const store = await loadProfileStore(modelConfigPath);
    assert.deepEqual(store.profiles, {});
    assert.equal(store.activeProfile, null);
    assert.equal(store.subagentRoles, undefined);
    assert.equal(store.customProviders, undefined);
  });
});
