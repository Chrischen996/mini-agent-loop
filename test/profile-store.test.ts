import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { mkdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  activateProfile,
  clearProfileStoreSyncCache,
  deleteProfile,
  getActiveProfile,
  listProfiles,
  loadProfileStore,
  loadProfileStoreSync,
  normalizeUrl,
  isValidCustomProviderId,
  ProfileStoreValidationError,
  removeProfile,
  resolveProfileStorePath,
  saveProfile,
  saveProfileStore,
  switchActiveProfile,
  upsertProfile,
  type ModelProfile,
  type ModelProfileStore,
} from "../src/profile-store.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tmpStorePath(): string {
  return path.join(tmpdir(), `mini-agent-test-${randomUUID()}`, "models.json");
}

function makeStore(overrides: Partial<ModelProfileStore> = {}): ModelProfileStore {
  return {
    version: 1,
    activeProfile: null,
    profiles: {},
    ...overrides,
  };
}

const SAMPLE_PROFILE: ModelProfile = {
  model: "openai/gpt-4o-mini",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-test",
};

// ─── normalizeUrl ─────────────────────────────────────────────────────────────

describe("normalizeUrl", () => {
  it("strips trailing slash", () => {
    assert.equal(normalizeUrl("https://api.example.com/v1/"), "https://api.example.com/v1");
  });

  it("leaves URL without trailing slash unchanged", () => {
    assert.equal(normalizeUrl("https://api.example.com/v1"), "https://api.example.com/v1");
  });

  it("trims whitespace", () => {
    assert.equal(normalizeUrl("  https://api.example.com/v1  "), "https://api.example.com/v1");
  });
});

describe("custom provider id validation", () => {
  it("uses the same provider-id rule as persisted custom providers", () => {
    assert.equal(isValidCustomProviderId("team"), true);
    assert.equal(isValidCustomProviderId("my-gateway-2"), true);
    assert.equal(isValidCustomProviderId("my_gateway"), false);
    assert.equal(isValidCustomProviderId("2team"), false);
    assert.equal(isValidCustomProviderId("-team"), false);
  });
});

// ─── resolveProfileStorePath ──────────────────────────────────────────────────

describe("resolveProfileStorePath", () => {
  it("returns MINI_AGENT_MODEL_CONFIG when set", () => {
    const original = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = "/custom/path/models.json";
    try {
      assert.equal(resolveProfileStorePath(), "/custom/path/models.json");
    } finally {
      if (original === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = original;
    }
  });

  it("defaults to ~/.mini-agent/models.json", () => {
    const original = process.env.MINI_AGENT_MODEL_CONFIG;
    delete process.env.MINI_AGENT_MODEL_CONFIG;
    try {
      const p = resolveProfileStorePath();
      assert.ok(p.includes(".mini-agent"));
      assert.ok(p.endsWith("models.json"));
    } finally {
      if (original !== undefined) process.env.MINI_AGENT_MODEL_CONFIG = original;
    }
  });
});

// ─── loadProfileStore (missing file) ─────────────────────────────────────────

describe("loadProfileStore — missing file fallback", () => {
  it("returns an empty store when the file does not exist", async () => {
    const storePath = tmpStorePath();
    const store = await loadProfileStore(storePath);
    assert.equal(store.version, 1);
    assert.equal(store.activeProfile, null);
    assert.deepEqual(store.profiles, {});
  });
});

// ─── saveProfileStore + loadProfileStore ──────────────────────────────────────

describe("saveProfileStore + loadProfileStore — round-trip", () => {
  let storePath: string;

  before(async () => {
    storePath = tmpStorePath();
    await mkdir(path.dirname(storePath), { recursive: true });
  });

  after(async () => {
    await rm(path.dirname(storePath), { recursive: true, force: true });
  });

  it("writes and reads back the store correctly", async () => {
    const store: ModelProfileStore = {
      version: 1,
      activeProfile: "fast",
      profiles: {
        fast: {
          model: "openai/gpt-4o-mini",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-abc",
        },
      },
    };
    await saveProfileStore(store, storePath);
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.version, 1);
    assert.equal(loaded.activeProfile, "fast");
    assert.deepEqual(loaded.profiles.fast, store.profiles.fast);
  });

  it("creates the file with 0600 permissions (owner-only)", async () => {
    await saveProfileStore(makeStore(), storePath);
    const info = await stat(storePath);
    // 0o100600 = regular file + rw-------
    const mode = info.mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it("atomically replaces an existing file", async () => {
    const storeA: ModelProfileStore = {
      version: 1,
      activeProfile: "old",
      profiles: { old: { model: "openai/gpt-3.5-turbo", baseUrl: "https://api.openai.com/v1", apiKey: "sk-old" } },
    };
    const storeB: ModelProfileStore = {
      version: 1,
      activeProfile: "new",
      profiles: { new: { model: "openai/gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "sk-new" } },
    };
    await saveProfileStore(storeA, storePath);
    await saveProfileStore(storeB, storePath);
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.activeProfile, "new");
    assert.ok("new" in loaded.profiles);
    assert.ok(!("old" in loaded.profiles));
  });

  it("round-trips an optional thinking level", async () => {
    const store = makeStore({
      activeProfile: "reasoning",
      profiles: {
        reasoning: { ...SAMPLE_PROFILE, thinkingLevel: "high" },
      },
    });
    await saveProfileStore(store, storePath);
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.profiles.reasoning?.thinkingLevel, "high");
  });

  it("round-trips optional per-model timeout overrides", async () => {
    const store = makeStore({
      activeProfile: "slow-thinker",
      profiles: {
        "slow-thinker": {
          ...SAMPLE_PROFILE,
          timeoutMs: 300_000,
          firstResponseTimeoutMs: 240_000,
          streamIdleTimeoutMs: 90_000,
        },
      },
    });
    await saveProfileStore(store, storePath);
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.profiles["slow-thinker"]?.timeoutMs, 300_000);
    assert.equal(loaded.profiles["slow-thinker"]?.firstResponseTimeoutMs, 240_000);
    assert.equal(loaded.profiles["slow-thinker"]?.streamIdleTimeoutMs, 90_000);
  });

  it("rejects per-model timeouts below the 1s minimum", () => {
    assert.throws(
      () => upsertProfile(makeStore(), "bad", { ...SAMPLE_PROFILE, timeoutMs: 500 }),
      ProfileStoreValidationError,
    );
    assert.throws(
      () => upsertProfile(makeStore(), "bad", { ...SAMPLE_PROFILE, streamIdleTimeoutMs: -1 }),
      ProfileStoreValidationError,
    );
  });
});

// ─── loadProfileStore — validation errors ─────────────────────────────────────

describe("loadProfileStore — validation errors", () => {
  let storePath: string;

  before(async () => {
    storePath = tmpStorePath();
    await mkdir(path.dirname(storePath), { recursive: true });
  });

  after(async () => {
    await rm(path.dirname(storePath), { recursive: true, force: true });
  });

  it("throws ProfileStoreValidationError for malformed JSON", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(storePath, "{not valid json");
    await assert.rejects(
      () => loadProfileStore(storePath),
      ProfileStoreValidationError,
    );
  });

  it("throws ProfileStoreValidationError for wrong schema version", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(storePath, JSON.stringify({ version: 99, activeProfile: null, profiles: {} }));
    await assert.rejects(
      () => loadProfileStore(storePath),
      ProfileStoreValidationError,
    );
  });

  it("throws ProfileStoreValidationError for invalid profile data", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(storePath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: { bad: { model: 42, baseUrl: "https://example.com", apiKey: "" } },
    }));
    await assert.rejects(
      () => loadProfileStore(storePath),
      ProfileStoreValidationError,
    );
  });
});

// ─── upsertProfile ────────────────────────────────────────────────────────────

describe("upsertProfile", () => {
  it("adds a new profile and makes it active by default", () => {
    const store = makeStore();
    const updated = upsertProfile(store, "fast", SAMPLE_PROFILE);
    assert.ok("fast" in updated.profiles);
    assert.equal(updated.activeProfile, "fast");
  });

  it("does not change activeProfile when makeActive=false", () => {
    const store = makeStore({ activeProfile: "existing" });
    const updated = upsertProfile(store, "new-profile", SAMPLE_PROFILE, false);
    assert.equal(updated.activeProfile, "existing");
  });

  it("normalizes baseUrl (strips trailing slash)", () => {
    const store = makeStore();
    const updated = upsertProfile(store, "test", { ...SAMPLE_PROFILE, baseUrl: "https://api.example.com/v1/" });
    assert.equal(updated.profiles.test!.baseUrl, "https://api.example.com/v1");
  });

  it("updates an existing profile in place", () => {
    const store = makeStore({
      activeProfile: "fast",
      profiles: { fast: SAMPLE_PROFILE },
    });
    const updated = upsertProfile(store, "fast", { ...SAMPLE_PROFILE, model: "openai/gpt-4o" });
    assert.equal(updated.profiles.fast!.model, "openai/gpt-4o");
  });

  it("throws for an empty profile name", () => {
    const store = makeStore();
    assert.throws(() => upsertProfile(store, "", SAMPLE_PROFILE));
  });
});

// ─── switchActiveProfile ──────────────────────────────────────────────────────

describe("switchActiveProfile", () => {
  it("changes activeProfile to an existing profile", () => {
    const store = makeStore({
      activeProfile: "a",
      profiles: { a: SAMPLE_PROFILE, b: SAMPLE_PROFILE },
    });
    const updated = switchActiveProfile(store, "b");
    assert.equal(updated.activeProfile, "b");
  });

  it("throws when the profile does not exist", () => {
    const store = makeStore({ profiles: { a: SAMPLE_PROFILE } });
    assert.throws(() => switchActiveProfile(store, "missing"));
  });
});

// ─── deleteProfile ────────────────────────────────────────────────────────────

describe("deleteProfile", () => {
  it("removes the specified profile", () => {
    const store = makeStore({
      activeProfile: "a",
      profiles: { a: SAMPLE_PROFILE, b: SAMPLE_PROFILE },
    });
    const updated = deleteProfile(store, "b");
    assert.ok(!("b" in updated.profiles));
    assert.ok("a" in updated.profiles);
    assert.equal(updated.activeProfile, "a");
  });

  it("resets activeProfile to another when the active profile is deleted", () => {
    const store = makeStore({
      activeProfile: "a",
      profiles: { a: SAMPLE_PROFILE, b: SAMPLE_PROFILE },
    });
    const updated = deleteProfile(store, "a");
    assert.ok(!("a" in updated.profiles));
    assert.equal(updated.activeProfile, "b");
  });

  it("sets activeProfile to null when the last profile is deleted", () => {
    const store = makeStore({
      activeProfile: "only",
      profiles: { only: SAMPLE_PROFILE },
    });
    const updated = deleteProfile(store, "only");
    assert.equal(updated.activeProfile, null);
    assert.deepEqual(updated.profiles, {});
  });

  it("throws when the profile does not exist", () => {
    const store = makeStore({ profiles: { a: SAMPLE_PROFILE } });
    assert.throws(() => deleteProfile(store, "missing"));
  });
});

// ─── getActiveProfile ─────────────────────────────────────────────────────────

describe("getActiveProfile", () => {
  it("returns the active profile data", () => {
    const store = makeStore({
      activeProfile: "fast",
      profiles: { fast: SAMPLE_PROFILE },
    });
    const profile = getActiveProfile(store);
    assert.deepEqual(profile, SAMPLE_PROFILE);
  });

  it("returns null when no active profile is set", () => {
    const store = makeStore({ profiles: { fast: SAMPLE_PROFILE } });
    assert.equal(getActiveProfile(store), null);
  });

  it("returns null when activeProfile points to a missing profile", () => {
    const store = makeStore({ activeProfile: "ghost", profiles: {} });
    assert.equal(getActiveProfile(store), null);
  });
});

// ─── listProfiles ─────────────────────────────────────────────────────────────

describe("listProfiles", () => {
  it("lists all profiles with active flag", () => {
    const store = makeStore({
      activeProfile: "a",
      profiles: { a: SAMPLE_PROFILE, b: { ...SAMPLE_PROFILE, model: "openai/gpt-4o" } },
    });
    const profiles = listProfiles(store);
    assert.equal(profiles.length, 2);
    const a = profiles.find((p) => p.name === "a");
    const b = profiles.find((p) => p.name === "b");
    assert.equal(a?.active, true);
    assert.equal(b?.active, false);
    assert.equal(b?.model, "openai/gpt-4o");
  });

  it("returns empty array for a store with no profiles", () => {
    assert.deepEqual(listProfiles(makeStore()), []);
  });
});

// ─── saveProfile / activateProfile / removeProfile (full disk round-trip) ──────

describe("saveProfile / activateProfile / removeProfile — disk helpers", () => {
  let storePath: string;

  before(async () => {
    storePath = tmpStorePath();
  });

  after(async () => {
    await rm(path.dirname(storePath), { recursive: true, force: true });
  });

  it("saveProfile creates and activates a profile", async () => {
    const store = await saveProfile("myprofile", SAMPLE_PROFILE, true, storePath);
    assert.equal(store.activeProfile, "myprofile");
    assert.ok("myprofile" in store.profiles);
    // Verify persisted
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.activeProfile, "myprofile");
  });

  it("activateProfile switches the active profile", async () => {
    // Add second profile first
    await saveProfile("other", { ...SAMPLE_PROFILE, model: "openai/gpt-4o" }, false, storePath);
    const store = await activateProfile("other", storePath);
    assert.equal(store.activeProfile, "other");
    // Verify persisted
    const loaded = await loadProfileStore(storePath);
    assert.equal(loaded.activeProfile, "other");
  });

  it("removeProfile deletes and persists the change", async () => {
    const store = await removeProfile("other", storePath);
    assert.ok(!("other" in store.profiles));
    const loaded = await loadProfileStore(storePath);
    assert.ok(!("other" in loaded.profiles));
  });
});

// ─── Model resolution with active profile ────────────────────────────────────

describe("loadLlmConfigFromEnv — active profile takes precedence", () => {
  let storePath: string;

  before(async () => {
    storePath = tmpStorePath();
    process.env.MINI_AGENT_MODEL_CONFIG = storePath;
  });

  after(async () => {
    delete process.env.MINI_AGENT_MODEL_CONFIG;
    await rm(path.dirname(storePath), { recursive: true, force: true });
  });

  it("loads model from active profile when no env override", async () => {
    // Save a profile to the store
    await saveProfile("coding-fast", {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://gateway.example/v1",
      apiKey: "profile-key-123",
    }, true, storePath);

    // Dynamically import so it picks up the updated store
    const { loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now());
    const config = loadLlmConfigFromEnv();
    assert.equal(config.model, "gpt-4o-mini");
    assert.equal(config.baseUrl, "https://gateway.example/v1");
    assert.equal(config.apiKey, "profile-key-123");
  });

  it("loads profile timeout overrides into the active LLM config", async () => {
    await saveProfile("slow-thinking", {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://gateway.example/v1",
      apiKey: "profile-key-456",
      timeoutMs: 600_000,
      firstResponseTimeoutMs: 300_000,
      streamIdleTimeoutMs: 180_000,
    }, true, storePath);

    const { loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now());
    const config = loadLlmConfigFromEnv();
    assert.equal(config.timeoutMs, 600_000);
    assert.equal(config.firstResponseTimeoutMs, 300_000);
    assert.equal(config.streamIdleTimeoutMs, 180_000);
  });

  it("explicit profile protocol forces anthropic-messages even on a bare domain", async () => {
    await saveProfile("anthropic-relay", {
      model: "anthropic/claude-opus-5-5",
      baseUrl: "https://www.example-relay.cc",
      apiKey: "relay-key",
      protocol: "anthropic-messages",
    }, true, storePath);

    const { loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now());
    const config = loadLlmConfigFromEnv();
    assert.equal(config.piModel?.api, "anthropic-messages");
    assert.equal(config.baseUrl, "https://www.example-relay.cc");
  });

  it("normalizes active profile base URLs before creating the runtime config", async () => {
    await saveProfile("openai-bare", {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://www.example-relay.cc",
      apiKey: "relay-key",
      protocol: "openai-completions",
    }, true, storePath);

    let { loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now());
    let config = loadLlmConfigFromEnv();
    assert.equal(config.baseUrl, "https://www.example-relay.cc/v1");

    await saveProfile("anthropic-v1", {
      model: "anthropic/claude-opus-5-5",
      baseUrl: "https://www.example-relay.cc/v1",
      apiKey: "relay-key",
      protocol: "anthropic-messages",
    }, true, storePath);

    ({ loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now()));
    config = loadLlmConfigFromEnv();
    assert.equal(config.baseUrl, "https://www.example-relay.cc");
    assert.equal(config.piModel?.baseUrl, "https://www.example-relay.cc");
  });

  it("profile without protocol falls back to URL-shape heuristics", async () => {
    await saveProfile("heuristic-relay", {
      model: "anthropic/claude-opus-5-5",
      baseUrl: "https://www.example-relay.cc",
      apiKey: "relay-key",
    }, true, storePath);

    const { loadLlmConfigFromEnv } = await import("../src/llm/index.ts?t=" + Date.now());
    const config = loadLlmConfigFromEnv();
    // Bare domain without /anthropic or /messages in the path is treated as
    // an OpenAI-compatible gateway (piModel dropped for the chat path).
    assert.notEqual(config.piModel?.api, "anthropic-messages");
  });

  it("rejects an unknown profile protocol", async () => {
    await assert.rejects(
      saveProfile("bogus-protocol", {
        model: "anthropic/claude-opus-5-5",
        baseUrl: "https://www.example-relay.cc",
        apiKey: "relay-key",
        protocol: "bogus" as ModelProfile["protocol"],
      }, true, storePath),
      ProfileStoreValidationError,
    );
  });
});

// ─── loadProfileStoreSync cache ──────────────────────────────────────────────

describe("loadProfileStoreSync cache", () => {
  it("caches repeated reads by mtime+size and sees writes after save", async () => {
    const storePath = tmpStorePath();
    await mkdir(path.dirname(storePath), { recursive: true });
    try {
      clearProfileStoreSyncCache();
      assert.equal(loadProfileStoreSync(storePath), null, "missing file reads as null");

      const first = makeStore({
        activeProfile: "a",
        profiles: { a: SAMPLE_PROFILE },
      });
      await saveProfileStore(first, storePath);
      const afterSave = loadProfileStoreSync(storePath);
      assert.equal(afterSave?.activeProfile, "a", "save invalidates the cache");

      // Cached hit: identical object identity across repeated calls.
      assert.equal(loadProfileStoreSync(storePath), afterSave);
      assert.equal(loadProfileStoreSync(storePath), afterSave);

      // External rewrite with a changed mtime is observed.
      await new Promise((resolve) => setTimeout(resolve, 15));
      const second = makeStore({
        activeProfile: "b",
        profiles: { b: SAMPLE_PROFILE },
      });
      await saveProfileStore(second, storePath);
      assert.equal(loadProfileStoreSync(storePath)?.activeProfile, "b");
    } finally {
      clearProfileStoreSyncCache();
      await rm(path.dirname(storePath), { recursive: true, force: true });
    }
  });

  it("keys the cache per store path", async () => {
    const firstPath = tmpStorePath();
    const secondPath = tmpStorePath();
    await mkdir(path.dirname(firstPath), { recursive: true });
    await mkdir(path.dirname(secondPath), { recursive: true });
    try {
      clearProfileStoreSyncCache();
      await saveProfileStore(makeStore({ activeProfile: "x" }), firstPath);
      await saveProfileStore(makeStore({ activeProfile: "y" }), secondPath);
      assert.equal(loadProfileStoreSync(firstPath)?.activeProfile, "x");
      assert.equal(loadProfileStoreSync(secondPath)?.activeProfile, "y");
      assert.equal(loadProfileStoreSync(firstPath)?.activeProfile, "x");
    } finally {
      clearProfileStoreSyncCache();
      await rm(path.dirname(firstPath), { recursive: true, force: true });
      await rm(path.dirname(secondPath), { recursive: true, force: true });
    }
  });
});
