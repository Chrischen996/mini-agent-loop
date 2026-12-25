import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  INITIAL_CUSTOM_MODEL_SETUP,
  parseReasoningChoice,
  parseThinkingLevel,
  normalizeCustomModelId,
  saveDiscoveredCustomProvider,
  validateCustomProviderBaseUrl,
} from "../src/tui/features/model-profile/add-custom-model.ts";
import { activateProfile, saveProfile, type ModelProfile } from "../src/profile-store.ts";
import { completeChat, loadLlmConfigFromEnv } from "../src/llm/index.ts";
import { resolveAutoProfileName } from "../src/tui/features/model-profile/index.ts";

describe("add custom model wizard", () => {
  const originalFetch = globalThis.fetch;
  const originalConfig = process.env.MINI_AGENT_MODEL_CONFIG;
  let root = "";

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalConfig === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
    else process.env.MINI_AGENT_MODEL_CONFIG = originalConfig;
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("parses reasoning and thinking-level choices", () => {
    assert.equal(parseReasoningChoice("yes"), true);
    assert.equal(parseReasoningChoice("no"), false);
    assert.equal(parseReasoningChoice("maybe"), null);
    assert.equal(parseThinkingLevel("xhigh"), "xhigh");
    assert.equal(parseThinkingLevel("ultra"), "ultra");
    assert.equal(parseThinkingLevel("nope"), null);
  });

  it("normalizes provider-qualified manual model ids", () => {
    assert.equal(normalizeCustomModelId("deepseek", "deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214");
    assert.equal(normalizeCustomModelId("deepseek", "deepseek/deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214");
  });

  it("validates API base URLs before starting discovery", () => {
    assert.deepEqual(
      validateCustomProviderBaseUrl("https://gateway.example/v1/"),
      { ok: true, baseUrl: "https://gateway.example/v1" },
    );
    const protocol = validateCustomProviderBaseUrl("ftp://gateway.example");
    const query = validateCustomProviderBaseUrl("https://gateway.example/v1?key=secret");
    const endpoint = validateCustomProviderBaseUrl("https://gateway.example/v1/chat/completions");
    assert.equal(protocol.ok, false);
    assert.equal(query.ok, false);
    assert.equal(endpoint.ok, false);
    if (protocol.ok || query.ok || endpoint.ok) assert.fail("Expected invalid base URLs to be rejected.");
    assert.match(protocol.error, /http or https/);
    assert.match(query.error, /query string/);
    assert.match(endpoint.error, /without \/chat\/completions/);
  });

  it("persists full thinking levels on discovered models", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "reasoner", context_length: 128000 }] }),
      { status: 200 },
    )) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      reasoning: true,
      thinkingLevel: "xhigh",
    });

    assert.deepEqual(result.models, ["team/reasoner"]);
    // Without a display name the provider id is the friendly name, and no
    // levels are advertised when reasoning stays off (this call has it on,
    // so the enabled set is returned for the post-save /effort hint).
    assert.equal(result.displayName, "team");
    assert.deepEqual(result.levels, ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, {
        compat?: { supportsReasoningEffort?: boolean };
        models: Array<{ reasoning?: boolean; reasoningEfforts?: Record<string, string | null>; defaultThinkingLevel?: string }>;
      }>;
    };
    const provider = stored.customProviders.team;
    assert.equal(provider.compat?.supportsReasoningEffort, undefined, "default Auto-detect leaves supportsReasoningEffort to the SDK");
    assert.equal(provider.models[0].reasoning, true);
    assert.equal(provider.models[0].defaultThinkingLevel, "xhigh");
    assert.deepEqual(provider.models[0].reasoningEfforts, {
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
      ultra: "ultra",
    });
  });

  it("persists a manually entered model id when /models is unavailable", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-manual-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("discovery unavailable");
    }) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      modelId: "vendor/private-model",
      reasoning: false,
      thinkingLevel: "off",
    });

    assert.equal(fetchCalls, 1);
    assert.equal(result.verification, "manual-fallback");
    assert.deepEqual(result.models, ["team/vendor/private-model"]);
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, { models: Array<{ id: string }> }>;
    };
    assert.deepEqual(stored.customProviders.team.models.map((model) => model.id), ["vendor/private-model"]);
  });

  it("resolves a unique namespaced match from /models and copies its metadata", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-resolve-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        {
          id: "deepseek/deepseek-v4.1-flash-1214-free",
          name: "DeepSeek V4.1 Flash 1214 Free",
          description: "It has a 1,048,576-token context window and can produce up to 384,000 output tokens in a single response, and it accepts text and image input, returning text.",
          supported_parameters: ["reasoning", "reasoning_effort", "tools"],
        },
        { id: "z-ai/glm-5.3-flash-free" },
      ],
    }), { status: 200 })) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "orcarouter",
      baseUrl: "https://api.orcarouter.ai/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      modelId: "deepseek-v4.1-flash-1214-free",
      reasoning: false,
      thinkingLevel: "off",
    });

    assert.equal(result.verification, "gateway");
    assert.deepEqual(result.resolvedModelId, {
      from: "deepseek-v4.1-flash-1214-free",
      to: "deepseek/deepseek-v4.1-flash-1214-free",
    });
    assert.deepEqual(result.models, ["orcarouter/deepseek/deepseek-v4.1-flash-1214-free"]);
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, {
        models: Array<{
          id: string;
          name?: string;
          contextWindow?: number;
          maxTokens?: number;
          input?: string[];
        }>;
      }>;
    };
    const model = stored.customProviders.orcarouter.models[0];
    assert.equal(model?.id, "deepseek/deepseek-v4.1-flash-1214-free");
    assert.equal(model?.name, "DeepSeek V4.1 Flash 1214 Free");
    assert.equal(model?.contextWindow, 1048576);
    assert.equal(model?.maxTokens, 384000);
    assert.deepEqual(model?.input, ["text", "image"]);
  });

  it("rejects an unlisted manual model with close gateway suggestions", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-suggest-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "deepseek/deepseek-v4.1-flash-1214-free" },
        { id: "z-ai/glm-5.3-flash-free" },
      ],
    }), { status: 200 })) as typeof fetch;

    await assert.rejects(
      () => saveDiscoveredCustomProvider({
        ...INITIAL_CUSTOM_MODEL_SETUP,
        provider: "orcarouter",
        baseUrl: "https://api.orcarouter.ai/v1",
        apiKey: "secret",
        protocol: "openai-completions",
        modelId: "deepseek-v4.1-flash-1215-free",
        reasoning: false,
        thinkingLevel: "off",
      }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /not listed by this gateway's \/models \(2 models\)/);
        assert.match(error.message, /Did you mean: deepseek\/deepseek-v4\.1-flash-1214-free/);
        return true;
      },
    );
  });

  it("saves a hidden gateway model id verbatim with the ! prefix", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-verbatim-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "deepseek",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      modelId: "!deepseek/deepseek-v4.1-flash",
      reasoning: false,
      thinkingLevel: "off",
    });

    assert.equal(fetchCalls, 0);
    assert.equal(result.verification, "manual-fallback");
    assert.equal(result.fallbackReason, "saved verbatim with '!'");
    assert.deepEqual(result.models, ["deepseek/deepseek/deepseek-v4.1-flash"]);
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, { models: Array<{ id: string }> }>;
    };
    assert.deepEqual(stored.customProviders.deepseek.models.map((model) => model.id), ["deepseek/deepseek-v4.1-flash"]);
  });

  it("merges a new model into an existing provider without dropping its models", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-merge-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: {},
      customProviders: {
        team: {
          displayName: "Old Team",
          baseUrl: "https://gateway.example/v1",
          protocol: "openai-completions",
          apiKey: "old-secret",
          compat: { thinkingFormat: "deepseek", supportsReasoningEffort: false },
          models: [{ id: "old-model", name: "Old Model", contextWindow: 262144 }],
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "old-secret",
      protocol: "openai-completions",
      modelId: "new-model",
      reasoning: true,
      thinkingLevel: "high",
      displayName: "Team Gateway",
    });

    assert.deepEqual(result.models, ["team/new-model"]);
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, {
        displayName?: string;
        compat?: { thinkingFormat?: string; supportsReasoningEffort?: boolean };
        models: Array<{ id: string; contextWindow?: number; reasoning?: boolean }>;
      }>;
    };
    const provider = stored.customProviders.team;
    assert.equal(provider.displayName, "Team Gateway");
    assert.deepEqual(provider.compat, {
      thinkingFormat: "deepseek",
      supportsReasoningEffort: false,
    });
    assert.deepEqual(provider.models.map((model) => model.id), ["old-model", "new-model"]);
    assert.equal(provider.models[0]?.contextWindow, 262144);
    assert.equal(provider.models[1]?.reasoning, true);
  });

  it("rejects reusing a provider id with different connection settings", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-conflict-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: {},
      customProviders: {
        team: {
          baseUrl: "https://old.example/v1",
          protocol: "openai-completions",
          apiKey: "old-secret",
          models: [{ id: "old-model", name: "Old Model" }],
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;

    await assert.rejects(
      saveDiscoveredCustomProvider({
        ...INITIAL_CUSTOM_MODEL_SETUP,
        provider: "team",
        baseUrl: "https://new.example/v1",
        apiKey: "old-secret",
        protocol: "openai-completions",
        modelId: "new-model",
      }),
      /already exists with different connection settings/,
    );
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, { baseUrl: string; models: Array<{ id: string }> }>;
    };
    assert.equal(stored.customProviders.team.baseUrl, "https://old.example/v1");
    assert.deepEqual(stored.customProviders.team.models.map((model) => model.id), ["old-model"]);
  });

  it("preserves richer metadata when re-adding an existing model", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-metadata-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: {},
      customProviders: {
        team: {
          baseUrl: "https://gateway.example/v1",
          protocol: "openai-completions",
          apiKey: "secret",
          models: [{
            id: "reasoner",
            name: "Reasoner",
            contextWindow: 262144,
            maxTokens: 32768,
            input: ["text", "image"],
            reasoning: true,
            reasoningEfforts: { off: null, high: "high" },
            defaultThinkingLevel: "high",
          }],
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;

    await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      modelId: "reasoner",
      reasoning: false,
      thinkingLevel: "off",
    });

    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, {
        models: Array<{
          id: string;
          name?: string;
          contextWindow?: number;
          maxTokens?: number;
          input?: string[];
          reasoning?: boolean;
          reasoningEfforts?: unknown;
          defaultThinkingLevel?: string;
        }>;
      }>;
    };
    const model = stored.customProviders.team.models[0]!;
    assert.equal(model.name, "Reasoner");
    assert.equal(model.contextWindow, 262144);
    assert.equal(model.maxTokens, 32768);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.equal(model.reasoning, false);
    assert.equal(model.reasoningEfforts, undefined);
    assert.equal(model.defaultThinkingLevel, undefined);
  });

  it("reserves the custom/add-custom-model picker sentinel", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-reserved-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    await assert.rejects(
      saveDiscoveredCustomProvider({
        ...INITIAL_CUSTOM_MODEL_SETUP,
        provider: "custom",
        baseUrl: "https://gateway.example/v1",
        apiKey: "secret",
        modelId: "add-custom-model",
      }),
      /reserved for the custom-model wizard/,
    );
  });

  it("stores a provider-qualified manual model id only once", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-qualified-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "deepseek",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      modelId: "deepseek/deepseek-v4.1-flash-1214",
      reasoning: false,
      thinkingLevel: "off",
    });
    assert.deepEqual(result.models, ["deepseek/deepseek-v4.1-flash-1214"]);
  });

  it("rejects whitespace in a manually entered model id", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-manual-invalid-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    await assert.rejects(
      saveDiscoveredCustomProvider({
        ...INITIAL_CUSTOM_MODEL_SETUP,
        provider: "team",
        baseUrl: "https://gateway.example/v1",
        apiKey: "secret",
        modelId: "private model",
      }),
      /Model id must not contain whitespace/,
    );
  });

  it("persists the display name and omits levels when reasoning is off", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-display-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "plain" }] }),
      { status: 200 },
    )) as typeof fetch;

    const withName = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      reasoning: false,
      thinkingLevel: "off",
      displayName: "Team Gateway",
    });
    assert.equal(withName.displayName, "Team Gateway");
    assert.deepEqual(withName.levels, [], "reasoning off advertises no effort levels");

    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, { displayName?: string; models: Array<{ reasoning?: boolean; reasoningEfforts?: unknown }> }>;
    };
    assert.equal(stored.customProviders.team.displayName, "Team Gateway");
    assert.equal(stored.customProviders.team.models[0].reasoning, false);
    assert.equal(stored.customProviders.team.models[0].reasoningEfforts, undefined,
      "non-reasoning models stay plain so the Effort picker shows only off");

    // An empty display name falls back to the provider id.
    const fallback = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      reasoning: false,
      thinkingLevel: "off",
      displayName: "   ",
    });
    assert.equal(fallback.displayName, "team");
    const fallbackStored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, { displayName?: string }>;
    };
    assert.equal(fallbackStored.customProviders.team.displayName, undefined,
      "an empty display name must not hide the model id behind the provider id");
  });

  it("keeps the display name after the auto-saved profile is activated", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-activate-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "reasoner" }] }),
      { status: 200 },
    )) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      reasoning: false,
      thinkingLevel: "off",
      displayName: "Team Gateway",
    });
    await saveProfile(result.displayName, {
      model: result.models[0]!,
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "openai-completions",
      thinkingLevel: "off",
    }, false);
    await activateProfile(result.displayName);

    const llm = loadLlmConfigFromEnv();
    assert.equal(llm.provider, "team");
    assert.equal(llm.model, "reasoner");
    assert.equal(llm.displayName, "Team Gateway");
  });

  it("normalizes bare OpenAI and /v1 Anthropic URLs in live requests after saving", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-urls-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({ version: 1, activeProfile: null, profiles: {} }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;

    const openaiSaved = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "openai-gw",
      baseUrl: "https://gateway.example",
      apiKey: "secret",
      protocol: "openai-completions",
      modelId: "chat-model",
      reasoning: false,
      thinkingLevel: "off",
    });
    await saveProfile("openai-gw-profile", {
      model: openaiSaved.models[0]!,
      baseUrl: "https://gateway.example",
      apiKey: "secret",
      protocol: "openai-completions",
    }, true);

    const anthropicSaved = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "anthropic-gw",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "anthropic-messages",
      modelId: "messages-model",
      reasoning: false,
      thinkingLevel: "off",
    });
    await saveProfile("anthropic-gw-profile", {
      model: anthropicSaved.models[0]!,
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
      protocol: "anthropic-messages",
    }, true);

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      if (url.includes("/chat/completions")) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "messages-model",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await completeChat(loadLlmConfigFromEnv(), [{ role: "user", content: "hi" }]);
    const { activateProfile } = await import("../src/profile-store.ts");
    await activateProfile("openai-gw-profile");
    await completeChat(loadLlmConfigFromEnv(), [{ role: "user", content: "hi" }]);
    assert.deepEqual(requestedUrls, [
      "https://gateway.example/v1/messages",
      "https://gateway.example/v1/chat/completions",
    ]);
  });

  it("does not silently replace a different profile with the same display name", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-profile-conflict-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: "deepseek",
      profiles: {
        deepseek: {
          model: "deepseek/old-model",
          baseUrl: "https://old.example/v1",
          apiKey: "old-key",
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    assert.equal(
      await resolveAutoProfileName("deepseek", {
        model: "deepseek/deepseek-v4.1-flash-1214",
        baseUrl: "https://new.example/v1",
        apiKey: "new-key",
      }),
      "deepseek (deepseek/deepseek-v4.1-flash-1214)",
    );
  });

  it("does not reuse a name when profile fields differ", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-profile-fields-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: {
        deepseek: {
          model: "deepseek/deepseek-v4.1-flash-1214",
          baseUrl: "https://gateway.example/v1/",
          apiKey: "old-key",
          protocol: "openai-completions",
          thinkingLevel: "high",
          timeoutMs: 120000,
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    const base: ModelProfile = {
      model: "deepseek/deepseek-v4.1-flash-1214",
      baseUrl: "https://gateway.example/v1",
      apiKey: "old-key",
      protocol: "openai-completions",
      thinkingLevel: "high",
      timeoutMs: 120000,
    };
    assert.equal(await resolveAutoProfileName("deepseek", base), "deepseek");
    for (const changed of [
      { apiKey: "new-key" },
      { protocol: "anthropic-messages" as const },
      { thinkingLevel: "max" as const },
      { timeoutMs: 240000 },
    ]) {
      assert.equal(
        await resolveAutoProfileName("deepseek", { ...base, ...changed }),
        "deepseek (deepseek/deepseek-v4.1-flash-1214)",
      );
    }
  });

  it("keeps adding a suffix when the conflict name already exists", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-add-custom-profile-suffix-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify({
      version: 1,
      activeProfile: null,
      profiles: {
        deepseek: { model: "old", baseUrl: "https://old.example/v1", apiKey: "old" },
        "deepseek (deepseek/deepseek-v4.1-flash-1214)": {
          model: "other",
          baseUrl: "https://other.example/v1",
          apiKey: "other",
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    assert.equal(
      await resolveAutoProfileName("deepseek", {
        model: "deepseek/deepseek-v4.1-flash-1214",
        baseUrl: "https://gateway.example/v1",
        apiKey: "new-key",
      }),
      "deepseek (deepseek/deepseek-v4.1-flash-1214) 2",
    );
  });
});
