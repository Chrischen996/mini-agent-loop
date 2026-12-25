import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  deleteProfile,
  getActiveProfile,
  getEffectiveProfile,
  listProfiles,
  loadProfileStore,
  removeCustomProviderCascade,
  resolveSubagentRoleLlmConfigs,
  saveCustomProviderWithProfiles,
  setSubagentRole,
  syncExistingProfilesForCustomProvider,
  upsertCustomProviderWithProfiles,
  upsertProfile,
  type CustomProviderProfile,
  type ModelProfileStore,
} from "../src/profile-store.ts";

function baseProvider(overrides: Partial<CustomProviderProfile> = {}): CustomProviderProfile {
  return {
    baseUrl: "http://127.0.0.1:11434/v1",
    protocol: "openai-completions",
    apiKey: "",
    keyless: true,
    models: [{ id: "llama3", reasoning: false }],
    ...overrides,
  };
}

function emptyStore(): ModelProfileStore {
  return { version: 1, activeProfile: null, profiles: {} };
}

describe("custom provider linked profiles", () => {
  it("persists provider and multiple profiles atomically with keyless fields preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mini-agent-store-sync-"));
    const storePath = join(dir, "nested", "models.json");
    const saved = await saveCustomProviderWithProfiles(
      "local-ollama",
      baseProvider(),
      [
        { name: "local-ollama-a", model: "local-ollama/llama3" },
        { name: "local-ollama-b", model: "local-ollama/qwen3", thinkingLevel: "low" },
      ],
      {},
      storePath,
    );
    assert.equal(saved.activeProfile, "local-ollama-a");
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.customProviders?.["local-ollama"]?.keyless, true);
    assert.equal(loaded.profiles["local-ollama-a"]?.providerName, "local-ollama");
    assert.equal(loaded.profiles["local-ollama-a"]?.keyless, true);
    assert.equal(loaded.profiles["local-ollama-a"]?.apiKey, "");
    assert.equal(loaded.profiles["local-ollama-b"]?.thinkingLevel, "low");
    assert.equal(getActiveProfile(loaded)?.model, "local-ollama/llama3");
    if (process.platform !== "win32") {
      assert.equal((await stat(storePath)).mode & 0o777, 0o600);
    }
  });

  it("empty drafts keep the existing activeProfile and do not create profiles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mini-agent-store-empty-drafts-"));
    const storePath = join(dir, "models.json");
    await saveCustomProviderWithProfiles(
      "local-ollama",
      baseProvider(),
      [{ name: "first", model: "local-ollama/llama3" }],
      {},
      storePath,
    );
    const after = await saveCustomProviderWithProfiles(
      "local-ollama",
      baseProvider({ baseUrl: "http://127.0.0.1:1234/v1" }),
      [],
      {},
      storePath,
    );
    assert.equal(after.activeProfile, "first");
    assert.deepEqual(Object.keys(after.profiles), ["first"]);
    assert.equal(after.customProviders?.["local-ollama"]?.baseUrl, "http://127.0.0.1:1234/v1");
  });

  it("avoids overwriting profiles owned by another provider or user", () => {
    let store = upsertProfile(emptyStore(), "Gateway", {
      model: "openai/gpt-4o",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-user",
    }, false);
    store = upsertCustomProviderWithProfiles(
      store,
      "team-gw",
      baseProvider({ apiKey: "secret", keyless: false }),
      [{ name: "Gateway", model: "team-gw/llama3" }],
    );
    assert.equal(store.profiles["Gateway"]?.apiKey, "sk-user");
    assert.equal(Object.keys(store.profiles).length, 2);
    assert.ok(store.activeProfile && store.profiles[store.activeProfile]?.providerName === "team-gw");
  });

  it("syncs provider connection changes into linked profiles via getEffectiveProfile and listProfiles", () => {
    let store = upsertCustomProviderWithProfiles(
      emptyStore(),
      "team-gw",
      baseProvider({ baseUrl: "https://old.example/v1", apiKey: "old-key", keyless: false }),
      [{ name: "linked", model: "team-gw/llama3" }],
    );
    store = upsertProfile(store, "standalone", {
      model: "custom/other",
      baseUrl: "https://other.example/v1",
      apiKey: "keep-me",
    }, false);
    const updatedProvider = baseProvider({
      baseUrl: "https://new.example/v1",
      apiKey: "new-key",
      keyless: false,
      protocol: "openai-completions",
    });
    store = {
      ...syncExistingProfilesForCustomProvider(store, "team-gw", updatedProvider),
      customProviders: { "team-gw": updatedProvider },
    };
    assert.equal(getEffectiveProfile(store, "linked")?.apiKey, "new-key");
    assert.equal(getEffectiveProfile(store, "linked")?.baseUrl, "https://new.example/v1");
    assert.equal(store.profiles["standalone"]?.apiKey, "keep-me");

    store = syncExistingProfilesForCustomProvider(store, "team-gw", baseProvider());
    store = { ...store, customProviders: { "team-gw": baseProvider() } };
    const effective = getEffectiveProfile(store, "linked");
    assert.equal(effective?.keyless, true);
    assert.equal(effective?.apiKey, "");
    const listed = listProfiles(store).find((item) => item.name === "linked");
    assert.equal(listed?.providerName, "team-gw");
    assert.equal(listed?.baseUrl, "http://127.0.0.1:11434/v1");
  });

  it("cascades deletion to linked profiles, activeProfile, and subagentRoles", () => {
    let store = upsertCustomProviderWithProfiles(
      emptyStore(),
      "team-gw",
      baseProvider(),
      [{ name: "linked", model: "team-gw/llama3" }],
    );
    store = upsertProfile(store, "keep", {
      model: "custom/keep",
      baseUrl: "https://keep.example/v1",
      apiKey: "keep-key",
    }, false);
    store = setSubagentRole(store, "researcher", "linked");
    store = setSubagentRole(store, "coder", "keep");
    store = setSubagentRole(store, "reviewer", "linked");
    const cleaned = removeCustomProviderCascade(store, "team-gw");
    assert.deepEqual(Object.keys(cleaned.profiles), ["keep"]);
    assert.equal(cleaned.customProviders?.["team-gw"], undefined);
    assert.equal(cleaned.activeProfile, "keep");
    assert.deepEqual(cleaned.subagentRoles, { coder: "keep" });
    assert.throws(() => removeCustomProviderCascade(cleaned, "team-gw"), /does not exist/);
  });

  it("resolves subagent role profiles through provider overrides and skips orphaned ones", () => {
    let store = upsertCustomProviderWithProfiles(
      emptyStore(),
      "team-gw",
      baseProvider({ apiKey: "provider-key", keyless: false }),
      [{ name: "linked", model: "team-gw/llama3" }],
    );
    store = {
      ...store,
      profiles: {
        linked: { ...store.profiles["linked"]!, apiKey: "stale-key" },
        orphan: { model: "x/y", baseUrl: "http://gone/v1", apiKey: "gone", providerName: "gone-provider" },
      },
      subagentRoles: { researcher: "linked", coder: "orphan" },
    };
    const resolved = resolveSubagentRoleLlmConfigs(store);
    assert.equal(resolved.researcher?.apiKey, "provider-key");
    assert.equal(resolved.coder, undefined);
    const { "team-gw": _removed, ...noProviders } = store.customProviders ?? {};
    assert.deepEqual(resolveSubagentRoleLlmConfigs({ ...store, customProviders: noProviders }), {});
    store = deleteProfile(store, "linked");
    assert.equal(getEffectiveProfile(store, "linked"), undefined);
  });
});
