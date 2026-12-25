import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findExactModelReferenceMatch,
  getAllModels,
  getAvailableModels,
  MODEL_REGISTRY,
  resolveModel,
  searchModels,
  clearPersistedCustomProviderModelsOverride,
  setPersistedCustomProviderModels,
} from "../src/models.ts";

describe("model selection", () => {
  it("lists only models with a configured credential", () => {
    setPersistedCustomProviderModels([]);
    try {
      const models = getAvailableModels({ DEEPSEEK_API_KEY: "test" });
      assert.deepEqual(
        models.map((model) => model.id),
        ["deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash", "deepseek-flash"],
      );
      assert.equal(models.find((model) => model.id === "deepseek-v4-flash")?.contextWindow, 1000000);
      assert.equal(models.find((model) => model.id === "deepseek-v4-pro")?.contextWindow, 1000000);
      assert.equal(getAvailableModels({ OPENAI_API_KEY: "test" }).some((model) => model.provider === "deepseek"), false);
    } finally {
      clearPersistedCustomProviderModelsOverride();
    }
  });

  it("assigns and normalizes output limits for custom models", () => {
    const env = {
      CUSTOM_LLM_KEY: "test",
      MINI_AGENT_MODELS: JSON.stringify([{
        provider: "small-gateway",
        id: "small-model",
        baseUrl: "https://small.example/v1",
        apiKeyEnv: "CUSTOM_LLM_KEY",
        contextWindow: 100,
        maxTokens: 1000,
      }]),
    };
    const model = getAvailableModels(env).find((item) => item.id === "small-model");
    assert.equal(model?.maxTokens, 99);
  });

  it("finds custom models by their friendly display name", () => {
    const models = [{
      ...getAllModels().find((model) => model.provider === "openai" && model.id === "gpt-4o-mini")!,
      provider: "team-gateway",
      id: "reasoner-v2",
      name: "Reasoner V2",
      displayName: "My Private Gateway",
    }];
    assert.equal(searchModels("private", models).length, 1);
    assert.equal(searchModels("my gateway", models).length, 1);
  });

  it("covers the generated multi-provider catalog", () => {
    setPersistedCustomProviderModels([]);
    try {
      const env = {
        AGNES_API_KEY: "test",
        OPENAI_API_KEY: "test",
        DEEPSEEK_API_KEY: "test",
        GEMINI_API_KEY: "test",
        MOONSHOT_API_KEY: "test",
        XAI_API_KEY: "test",
        MISTRAL_API_KEY: "test",
        GROQ_API_KEY: "test",
        OPENROUTER_API_KEY: "test",
        TOKENROUTER_API_KEY: "test",
        ORCAROUTER_API_KEY: "test",
      };
      assert.deepEqual(
        [...new Set(getAvailableModels(env).map((model) => model.provider))],
        ["agnes-ai", "deepseek", "google", "groq", "mistral", "moonshotai", "moonshotai-cn", "openai", "openai-codex", "openrouter", "xai", "tokenrouter", "orcarouter"],
      );
      assert.ok(getAllModels().every((model) => model.contextWindow > 0 && model.maxTokens > 0));
    } finally {
      clearPersistedCustomProviderModelsOverride();
    }
  });

  it("registers Grok 4.6 and Gemini 3.6/3.7 Flash with documented metadata", () => {
    const grok = getAllModels().find((model) => model.provider === "xai" && model.id === "grok-4.6");
    assert.ok(grok);
    assert.equal(grok.name, "Grok 4.6");
    assert.equal(grok.baseUrl, "https://api.x.ai/v1");
    assert.equal(grok.reasoning, true);
    assert.deepEqual(grok.capabilities.input, ["text", "image"]);
    assert.equal(grok.contextWindow, 500000);
    assert.equal(grok.maxTokens, 500000);
    assert.deepEqual(grok.cost, {
      input: 2,
      output: 6,
      cacheRead: 0.5,
      cacheWrite: 0,
    });

    for (const modelId of ["gemini-3.6-flash", "gemini-3.7-flash"] as const) {
      const gemini = getAllModels().find((model) => model.provider === "google" && model.id === modelId);
      assert.ok(gemini, `Expected google/${modelId}`);
      assert.equal(gemini.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
      assert.equal(gemini.reasoning, true);
      assert.deepEqual(gemini.capabilities.input, ["text", "image"]);
      assert.equal(gemini.contextWindow, 1048576);
      assert.equal(gemini.maxTokens, 65536);
      assert.deepEqual(gemini.cost, {
        input: 1.5,
        output: 7.5,
        cacheRead: 0.15,
        cacheWrite: 0,
      });
      assert.deepEqual(gemini.thinkingLevelMap, { off: null });

      const vertex = getAllModels().find(
        (model) => model.provider === "google-vertex" && model.id === modelId,
      );
      assert.ok(vertex, `Expected google-vertex/${modelId}`);
      assert.equal(vertex.api, "google-vertex");
      assert.equal(vertex.contextWindow, 1048576);
      assert.equal(vertex.maxTokens, 65536);

      assert.equal(resolveModel(`google/${modelId}`).id, modelId);
      assert.ok(searchModels(modelId).some((model) => model.provider === "google" && model.id === modelId));
    }

    assert.equal(
      getAllModels().find((model) => model.provider === "google" && model.id === "gemini-3.6-flash")?.name,
      "Gemini 3.6 Flash",
    );
    assert.equal(
      getAllModels().find((model) => model.provider === "google" && model.id === "gemini-3.7-flash")?.name,
      "Gemini 3.7 Flash",
    );

    assert.equal(resolveModel("xai/grok-4.6").id, "grok-4.6");
    assert.ok(searchModels("grok-4.6").some((model) => model.provider === "xai" && model.id === "grok-4.6"));

    const grok47 = getAllModels().find((model) => model.provider === "xai" && model.id === "grok-4.7");
    assert.ok(grok47);
    assert.equal(grok47.name, "Grok 4.7");
    assert.equal(grok47.baseUrl, "https://api.x.ai/v1");
    assert.equal(grok47.reasoning, true);
    assert.deepEqual(grok47.capabilities.input, ["text", "image"]);
    assert.equal(grok47.contextWindow, 500000);
    assert.equal(grok47.maxTokens, 500000);
    assert.equal(resolveModel("xai/grok-4.7").id, "grok-4.7");
    assert.ok(searchModels("grok-4.7").some((model) => model.provider === "xai" && model.id === "grok-4.7"));
  });

  it("registers both regional Kimi K3 models with their documented metadata", () => {
    const models = getAllModels().filter(
      (model) => model.id === "kimi-k3" && (model.provider === "moonshotai" || model.provider === "moonshotai-cn"),
    );
    const qualifiedReferences = models.map((model) => `${model.provider}/${model.id}`).sort();
    assert.deepEqual(qualifiedReferences, ["moonshotai-cn/kimi-k3", "moonshotai/kimi-k3"]);

    const byProvider = new Map(models.map((model) => [model.provider, model]));
    assert.equal(byProvider.get("moonshotai")?.baseUrl, "https://api.moonshot.ai/v1");
    assert.equal(byProvider.get("moonshotai-cn")?.baseUrl, "https://api.moonshot.cn/v1");

    for (const model of models) {
      assert.equal(model.name, "Kimi K3");
      assert.equal(model.contextWindow, 1048576);
      assert.equal(model.maxTokens, 131072);
      assert.equal(model.reasoning, true);
      assert.deepEqual(model.capabilities.input, ["text", "image"]);
      assert.equal(model.capabilities.tools, true);
      assert.deepEqual(model.cost, {
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 0,
      });
      assert.deepEqual(model.compat, {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: true,
        maxTokensField: "max_completion_tokens",
        supportsStrictMode: false,
        thinkingFormat: "openai",
      });
      assert.deepEqual(model.thinkingLevelMap, {
        off: null,
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      });
    }

    const searchReferences = searchModels("k3").map((model) => `${model.provider}/${model.id}`);
    for (const reference of qualifiedReferences) {
      assert.ok(searchReferences.includes(reference), `Expected search results to include ${reference}`);
    }
    for (const reference of qualifiedReferences) {
      const resolved = resolveModel(reference);
      assert.equal(`${resolved.provider}/${resolved.id}`, reference);
    }
  });

  it("registers Kimi Coding's OpenAI-compatible models alongside its Anthropic models", () => {
    const models = getAllModels().filter((model) => model.provider === "kimi-coding");
    const byId = new Map(models.map((model) => [model.id, model]));

    assert.equal(byId.get("k2p7")?.api, "anthropic-messages");
    assert.equal(byId.get("k3")?.api, "openai-completions");
    assert.equal(byId.get("k3")?.baseUrl, "https://api.kimi.com/coding/v1");
    assert.equal(byId.get("k3")?.contextWindow, 1048576);
    assert.equal(byId.get("k3")?.maxTokens, 131072);
    assert.equal(byId.get("k3")?.piModel?.api, "openai-completions");
    assert.equal(byId.get("kimi-for-coding-highspeed")?.thinkingLevelMap?.off, null);
  });

  it("registers TokenRouter's fixed Kimi K3 Free route with compatible metadata", () => {
    const models = getAllModels().filter(
      (model) => model.provider === "tokenrouter" && model.id === "kimi-k3-free",
    );
    assert.equal(models.length, 1);
    const model = models[0];
    assert.ok(model);
    assert.equal(model.provider, "tokenrouter");
    assert.equal(model.baseUrl, "https://api.tokenrouter.io/v1");
    assert.deepEqual(model.apiKeyEnv, ["TOKENROUTER_API_KEY"]);
    assert.deepEqual(model.capabilities.input, ["text"]);
    assert.equal(model.capabilities.tools, true);
    assert.equal(model.reasoning, false);
    assert.equal(model.contextWindow, 128000);
    assert.equal(model.maxTokens, 16384);
    assert.deepEqual(model.cost, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.deepEqual(model.compat, {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
      thinkingFormat: "openai",
    });

    const available = getAvailableModels({ TOKENROUTER_API_KEY: "test" });
    assert.ok(available.some((item) => item.provider === "tokenrouter" && item.id === "kimi-k3-free"));

    const qualifiedReference = "tokenrouter/kimi-k3-free";
    assert.ok(searchModels("kimi-k3-free").some(
      (item) => `${item.provider}/${item.id}` === qualifiedReference,
    ));

    const resolved = resolveModel(qualifiedReference);
    assert.equal(resolved.provider, "tokenrouter");
    assert.equal(resolved.id, "kimi-k3-free");
    assert.equal(resolved.baseUrl, "https://api.tokenrouter.io/v1");
  });

  it("registers Ox Alpha under OpenRouter instead of TokenRouter", () => {
    const openrouterModels = getAllModels().filter(
      (model) => model.provider === "openrouter" && model.id === "ox-alpha",
    );
    assert.equal(openrouterModels.length, 1);
    const model = openrouterModels[0];
    assert.ok(model);
    assert.equal(model.baseUrl, "https://openrouter.ai/api/v1");
    assert.deepEqual(model.apiKeyEnv, ["OPENROUTER_API_KEY"]);
    assert.equal(model.reasoning, true);
    assert.equal(model.contextWindow, 1000000);
    assert.equal(model.maxTokens, 131072);
    assert.deepEqual(model.cost, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.equal(getAllModels().some(
      (item) => item.provider === "tokenrouter" && item.id === "ox-alpha",
    ), false);
    assert.ok(getAvailableModels({ OPENROUTER_API_KEY: "test" }).some(
      (item) => item.provider === "openrouter" && item.id === "ox-alpha",
    ));

    const resolved = resolveModel("openrouter/ox-alpha");
    assert.equal(resolved.provider, "openrouter");
    assert.equal(resolved.id, "ox-alpha");
    assert.equal(resolved.baseUrl, "https://openrouter.ai/api/v1");
  });

  it("registers OrcaRouter's free routes with compatible metadata", () => {
    const models = getAllModels().filter((model) => model.provider === "orcarouter");
    assert.deepEqual(
      models.map((model) => model.id),
      ["orcarouter/free", "deepseek/deepseek-v4-flash-free", "tencent/hy3-free", "z-ai/glm-5.3-flash-free"],
    );

    for (const model of models) {
      assert.equal(model.provider, "orcarouter");
      assert.equal(model.baseUrl, "https://api.orcarouter.ai/v1");
      assert.deepEqual(model.apiKeyEnv, ["ORCAROUTER_API_KEY"]);
      assert.equal(model.capabilities.tools, true);
      assert.equal(model.reasoning, false);
      assert.deepEqual(model.cost, {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });
      assert.deepEqual(model.compat, {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        maxTokensField: "max_tokens",
        supportsStrictMode: false,
        thinkingFormat: "openai",
      });
    }

    assert.deepEqual(
      models.find((model) => model.id === "orcarouter/free")?.capabilities.input,
      ["text"],
    );
    assert.deepEqual(
      models.find((model) => model.id === "deepseek/deepseek-v4-flash-free")?.capabilities.input,
      ["text"],
    );
    assert.deepEqual(
      models.find((model) => model.id === "tencent/hy3-free")?.capabilities.input,
      ["text"],
    );
    assert.deepEqual(
      models.find((model) => model.id === "z-ai/glm-5.3-flash-free")?.capabilities.input,
      ["text", "image"],
    );

    const flashFree = models.find((model) => model.id === "deepseek/deepseek-v4-flash-free");
    assert.equal(flashFree?.contextWindow, 1048576);
    assert.equal(flashFree?.maxTokens, 16384);
    assert.equal(
      models.find((model) => model.id === "tencent/hy3-free")?.contextWindow,
      262144,
    );
    assert.equal(
      models.find((model) => model.id === "z-ai/glm-5.3-flash-free")?.contextWindow,
      1048576,
    );

    const available = getAvailableModels({ ORCAROUTER_API_KEY: "test" });
    for (const id of models.map((model) => model.id)) {
      assert.ok(available.some((item) => item.provider === "orcarouter" && item.id === id), `Expected orcarouter/${id} to be available`);
    }

    const resolved = resolveModel("orcarouter/deepseek/deepseek-v4-flash-free");
    assert.equal(resolved.provider, "orcarouter");
    assert.equal(resolved.id, "deepseek/deepseek-v4-flash-free");
    assert.equal(resolved.baseUrl, "https://api.orcarouter.ai/v1");

    assert.ok(searchModels("orcarouter").some((item) => item.provider === "orcarouter"));
  });

  it("registers the current flagship model for each adapted provider", () => {
    const expected = [
      ["openai", "gpt-6.1-terra", "https://api.openai.com/v1", ["OPENAI_API_KEY"]],
      ["openai-codex", "gpt-6.1-terra", "https://chatgpt.com/backend-api", ["OPENAI_CODEX_AUTH_JSON", "OPENAI_API_KEY"]],
      ["azure-openai-responses", "gpt-6-astra", "", ["AZURE_OPENAI_API_KEY"]],
      ["anthropic", "claude-sonnet-5-5", "https://api.anthropic.com", ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]],
      ["google", "gemini-4-argon", "https://generativelanguage.googleapis.com/v1beta", ["GEMINI_API_KEY", "GOOGLE_API_KEY"]],
      ["deepseek", "deepseek-v4.1-flash", "https://api.deepseek.com", ["DEEPSEEK_API_KEY"]],
      ["qwen", "qwen3.8-max-prime", "https://dashscope.aliyuncs.com/compatible-mode/v1", ["DASHSCOPE_API_KEY"]],
      ["moonshotai", "kimi-k3.1-pro", "https://api.moonshot.ai/v1", ["MOONSHOT_API_KEY"]],
      ["moonshotai-cn", "kimi-k3.1-pro", "https://api.moonshot.cn/v1", ["MOONSHOT_API_KEY"]],
      ["minimax", "MiniMax-M3.1-Flash", "https://api.minimax.io/anthropic", ["MINIMAX_API_KEY"]],
      ["minimax-cn", "MiniMax-M3.1-Flash", "https://api.minimaxi.com/anthropic", ["MINIMAX_CN_API_KEY"]],
      ["zai", "glm-5.3", "https://api.z.ai/api/coding/paas/v4", ["ZAI_API_KEY"]],
      ["zai-coding-cn", "glm-5.3", "https://open.bigmodel.cn/api/coding/paas/v4", ["ZAI_CODING_CN_API_KEY"]],
      ["xiaomi", "mimo-v2.6-pro", "https://api.xiaomimimo.com/v1", ["XIAOMI_API_KEY"]],
      ["mistral", "mistral-large-4-0", "https://api.mistral.ai", ["MISTRAL_API_KEY"]],
      ["nvidia", "nvidia/nemotron-3.5-super-vl", "https://integrate.api.nvidia.com/v1", ["NVIDIA_API_KEY"]],
      ["xai", "grok-4.20", "https://api.x.ai/v1", ["XAI_API_KEY"]],
      ["fireworks", "accounts/fireworks/models/ember-1", "https://api.fireworks.ai/inference/v1", ["FIREWORKS_API_KEY"]],
      ["ant-ling", "Ling-3.1-flash", "https://api.ant-ling.com/v1", ["ANT_LING_API_KEY"]],
      ["cohere", "command-a-plus", "https://api.cohere.com/compatibility/v1", ["COHERE_API_KEY"]],
      ["perplexity", "sonar-pro", "https://api.perplexity.ai", ["PERPLEXITY_API_KEY"]],
      ["stepfun", "step-5-preview", "https://api.stepfun.com/v1", ["STEPFUN_API_KEY"]],
      ["openrouter", "openai/gpt-6.1-terra", "https://openrouter.ai/api/v1", ["OPENROUTER_API_KEY"]],
    ] as const;

    for (const [provider, id, baseUrl, apiKeyEnv] of expected) {
      const model = getAllModels().find((item) => item.provider === provider && item.id === id);
      assert.ok(model, `Expected ${provider}/${id}`);
      assert.equal(model.baseUrl, baseUrl, `${provider}/${id} baseUrl`);
      assert.deepEqual(model.apiKeyEnv, [...apiKeyEnv], `${provider}/${id} apiKeyEnv`);
      assert.ok(model.contextWindow >= 128000, `${provider}/${id} contextWindow`);
      assert.ok(model.maxTokens > 0, `${provider}/${id} maxTokens`);
      assert.equal(resolveModel(`${provider}/${id}`).id, id);
    }

    assert.ok(getAvailableModels({ COHERE_API_KEY: "test" }).some((model) => model.provider === "cohere"));
    assert.ok(getAvailableModels({ PERPLEXITY_API_KEY: "test" }).some((model) => model.provider === "perplexity"));
    assert.ok(getAvailableModels({ STEPFUN_API_KEY: "test" }).some((model) => model.provider === "stepfun"));
    assert.ok(searchModels("gpt-6.1").some((model) => model.provider === "openai" && model.id === "gpt-6.1-terra"));
    assert.ok(searchModels("gemini-4").some((model) => model.id === "gemini-4-argon"));
  });

  it("registers GPT-6 Astra on OpenAI API and OpenAI Codex", () => {
    const apiModel = getAllModels().find(
      (model) => model.provider === "openai" && model.id === "gpt-6-astra",
    );
    assert.ok(apiModel);
    assert.equal(apiModel.name, "GPT-6 Astra");
    assert.equal(apiModel.api, "openai-responses");
    assert.equal(apiModel.baseUrl, "https://api.openai.com/v1");
    assert.deepEqual(apiModel.apiKeyEnv, ["OPENAI_API_KEY"]);
    assert.equal(apiModel.reasoning, true);
    assert.deepEqual(apiModel.capabilities.input, ["text", "image"]);
    assert.equal(apiModel.capabilities.tools, true);
    assert.equal(apiModel.contextWindow, 272000);
    assert.equal(apiModel.maxTokens, 128000);
    assert.deepEqual(apiModel.thinkingLevelMap, {
      off: "none",
      xhigh: "xhigh",
      max: "max",
    });
    assert.deepEqual(apiModel.compat, { supportsToolSearch: true });
    assert.deepEqual(apiModel.cost, {
      input: 2.5,
      output: 15,
      cacheRead: 0.25,
      cacheWrite: 3.125,
      tiers: [{
        inputTokensAbove: 272000,
        input: 5,
        output: 22.5,
        cacheRead: 0.5,
        cacheWrite: 6.25,
      }],
    });
    assert.ok(apiModel.piModel);

    const codexModel = getAllModels().find(
      (model) => model.provider === "openai-codex" && model.id === "gpt-6-astra",
    );
    assert.ok(codexModel);
    assert.equal(codexModel.name, "GPT-6 Astra");
    assert.equal(codexModel.api, "openai-codex-responses");
    assert.equal(codexModel.baseUrl, "https://chatgpt.com/backend-api");
    assert.deepEqual(codexModel.apiKeyEnv, ["OPENAI_CODEX_AUTH_JSON", "OPENAI_API_KEY"]);
    assert.equal(codexModel.reasoning, true);
    assert.deepEqual(codexModel.capabilities.input, ["text", "image"]);
    assert.equal(codexModel.capabilities.tools, true);
    assert.equal(codexModel.contextWindow, 372000);
    assert.equal(codexModel.maxTokens, 128000);
    assert.deepEqual(codexModel.thinkingLevelMap, {
      xhigh: "xhigh",
      max: "max",
      minimal: "low",
    });
    assert.deepEqual(codexModel.compat, { supportsToolSearch: true });
    assert.ok(codexModel.piModel);

    assert.ok(getAvailableModels({ OPENAI_API_KEY: "test" }).some(
      (model) => model.provider === "openai" && model.id === "gpt-6-astra",
    ));
    assert.ok(getAvailableModels({ OPENAI_CODEX_AUTH_JSON: "test" }).some(
      (model) => model.provider === "openai-codex" && model.id === "gpt-6-astra",
    ));
    const apiResolved = resolveModel("openai/gpt-6-astra");
    assert.equal(apiResolved.provider, "openai");
    assert.equal(apiResolved.id, "gpt-6-astra");
    assert.equal(apiResolved.baseUrl, "https://api.openai.com/v1");

    const codexResolved = resolveModel("openai-codex/gpt-6-astra");
    assert.equal(codexResolved.provider, "openai-codex");
    assert.equal(codexResolved.id, "gpt-6-astra");
    assert.equal(codexResolved.baseUrl, "https://chatgpt.com/backend-api");

    const searchReferences = searchModels("gpt-6-astra").map(
      (model) => `${model.provider}/${model.id}`,
    );
    assert.ok(searchReferences.includes("openai/gpt-6-astra"));
    assert.ok(searchReferences.includes("openai-codex/gpt-6-astra"));
    assert.ok(searchModels("astra").some(
      (model) => model.provider === "openai" && model.id === "gpt-6-astra",
    ));
  });

  it("registers Agnes AI with its documented OpenAI-compatible capabilities", () => {
    const models = getAvailableModels({ AGNES_API_KEY: "test" })
      .filter((model) => model.provider === "agnes-ai");
    assert.deepEqual(models.map((model) => model.id), ["agnes-2.0-flash", "agnes-2.5-flash", "agnes-3.0-flash"]);
    assert.ok(models.every((model) => model.baseUrl === "https://apihub.agnes-ai.com/v1"));
    assert.ok(models.every((model) => model.capabilities.tools && model.capabilities.input.includes("image")));
    assert.ok(models.every((model) => model.contextWindow === 524288 && model.maxTokens === 65536));
    const flash = models.find((model) => model.id === "agnes-3.0-flash");
    assert.equal(flash?.name, "Agnes 3.0 Flash");
    assert.deepEqual(flash?.compat, {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled" },
      },
    });
  });

  it("matches qualified and unqualified model references case-insensitively", () => {
    const models = [MODEL_REGISTRY["deepseek-v4-flash"]!];
    assert.equal(findExactModelReferenceMatch("DEEPSEEK/DEEPSEEK-V4-FLASH", models)?.model?.id, "deepseek-v4-flash");
    assert.equal(findExactModelReferenceMatch("DeepSeek-V4-Flash", models)?.model?.id, "deepseek-v4-flash");
  });

  it("honors an explicit anthropic-messages protocol for a non-catalog model", () => {
    // Custom relay model names are not in the catalog: resolveModel must still
    // honor the explicit protocol and build a PiModel so chat dispatch actually
    // routes Anthropic Messages (with any /v1 suffix stripped for the SDK).
    const resolved = resolveModel("my-relay-claude", "https://relay.example/v1", "anthropic-messages");
    assert.equal(resolved.api, "anthropic-messages");
    assert.ok(resolved.piModel, "fallback must build a piModel or chat dispatch ignores the protocol");
    assert.equal(resolved.piModel?.api, "anthropic-messages");
    assert.equal(resolved.piModel?.baseUrl, "https://relay.example");
    // Without an explicit protocol the unknown-id fallback stays Chat
    // Completions on the user-supplied base URL (no /v1 rewrite there).
    const plain = resolveModel("my-relay-gpt", "https://relay.example");
    assert.equal(plain.api, "openai-completions");
    assert.equal(plain.baseUrl, "https://relay.example");
  });

  it("can switch a catalog model to OpenAI Responses or Anthropic Messages", () => {
    const source = getAllModels().find((model) => model.api === "openai-completions");
    assert.ok(source, "the catalog must include an OpenAI-compatible model");
    const reference = `${source.provider}/${source.id}`;

    const responses = resolveModel(reference, "https://gateway.example/v1", "openai-responses");
    assert.equal(responses.api, "openai-responses");
    assert.equal(responses.piModel?.api, "openai-responses");
    assert.equal(responses.baseUrl, "https://gateway.example/v1");

    const messages = resolveModel(reference, "https://gateway.example/v1", "anthropic-messages");
    assert.equal(messages.api, "anthropic-messages");
    assert.equal(messages.piModel?.api, "anthropic-messages");
    // The Anthropic SDK appends /v1/messages itself.
    assert.equal(messages.baseUrl, "https://gateway.example");
  });

  it("maps legacy DeepSeek aliases to the generated catalog", () => {
    assert.equal(resolveModel("deepseek/deepseek-chat").id, "deepseek-v4-flash");
    assert.equal(resolveModel("deepseek-reasoner").id, "deepseek-v4-pro");
  });

  it("resolves MiniMax model ids case-insensitively", () => {
    assert.equal(resolveModel("minimax/MiniMax-M3.1-flash").id, "MiniMax-M3.1-Flash");
  });

  it("maps dotted Claude version aliases to hyphenated catalog ids", () => {
    assert.equal(resolveModel("claude-sonnet-4.6").id, "claude-sonnet-4-6");
    assert.equal(resolveModel("sonnet-4.6").id, "claude-sonnet-4-6");
    assert.equal(resolveModel("claude-sonnet-5.5").id, "claude-sonnet-5-5");
    assert.equal(resolveModel("opus-5.5").id, "claude-opus-5-5");
    assert.equal(resolveModel("haiku-5.5").id, "claude-haiku-5-5");
    assert.equal(resolveModel("fable-5.1").id, "claude-fable-5-1");
    assert.equal(resolveModel("fable-5.2").id, "claude-fable-5-2");
    assert.ok(searchModels("sonnet-4.6").some((model) => model.id === "claude-sonnet-4-6"));
    assert.ok(searchModels("sonnet-5.5").some((model) => model.id === "claude-sonnet-5-5"));
  });

  it("keeps Anthropic native transport on the official API host", () => {
    const model = getAllModels().find((item) => item.provider === "anthropic");
    assert.ok(model?.piModel);
    const resolved = resolveModel(`anthropic/${model.id}`, "https://api.anthropic.com");
    assert.equal(resolved.baseUrl, "https://api.anthropic.com");
    assert.ok(resolved.piModel);
    assert.equal(resolved.piModel?.api, "anthropic-messages");
  });

  it("appends /v1 for a bare OpenAI-compatible Claude gateway origin", () => {
    const resolved = resolveModel("anthropic/claude-sonnet-4-6", "https://ai.wudi987.com");
    assert.equal(resolved.baseUrl, "https://ai.wudi987.com/v1");
    assert.equal(resolved.piModel, undefined);
    assert.equal(resolveModel("anthropic/claude-sonnet-4-6", "https://ai.wudi987.com/v1").baseUrl, "https://ai.wudi987.com/v1");
    const native = resolveModel("anthropic/claude-sonnet-4-6", "https://ai.wudi987.com", "anthropic-messages");
    assert.equal(native.baseUrl, "https://ai.wudi987.com");
    assert.ok(native.piModel);
  });

  it("routes a generic Claude 中转站 through OpenAI-compatible Chat Completions", () => {
    const model = getAllModels().find((item) => item.provider === "anthropic");
    assert.ok(model?.piModel);
    const resolved = resolveModel(`anthropic/${model.id}`, "https://api.sparkcode.top/v1");
    assert.equal(resolved.baseUrl, "https://api.sparkcode.top/v1");
    assert.equal(resolved.piModel, undefined);
    assert.equal(resolved.api, "anthropic-messages");
  });

  it("keeps Anthropic Messages when a custom gateway looks like /v1/messages", () => {
    const model = getAllModels().find((item) => item.provider === "anthropic");
    assert.ok(model);
    const resolved = resolveModel(`anthropic/${model.id}`, "https://gw.example/anthropic/v1");
    assert.ok(resolved.piModel);
    assert.equal(resolved.baseUrl, "https://gw.example/anthropic");
    assert.equal(resolved.piModel?.baseUrl, "https://gw.example/anthropic");
  });

  it("can force Anthropic Messages on a generic Claude gateway", () => {
    const model = getAllModels().find((item) => item.provider === "anthropic");
    assert.ok(model);
    const resolved = resolveModel(`anthropic/${model.id}`, "https://api.sparkcode.top/v1", "anthropic-messages");
    assert.ok(resolved.piModel);
    assert.equal(resolved.baseUrl, "https://api.sparkcode.top");
    assert.equal(resolved.piModel?.baseUrl, "https://api.sparkcode.top");
  });

  it("reports duplicate unqualified ids as ambiguous", () => {
    const models = [
      { ...MODEL_REGISTRY["gpt-4.1"]!, provider: "gateway-a" },
      { ...MODEL_REGISTRY["gpt-4.1"]!, provider: "gateway-b", baseUrl: "https://other.example/v1" },
    ];
    const match = findExactModelReferenceMatch("gpt-4.1", models);
    assert.equal(match?.ambiguous, true);
    if (match?.ambiguous) assert.equal(match.matches.length, 2);
  });

  it("supports model ids containing slashes", () => {
    const models = getAllModels({ OPENROUTER_API_KEY: "test" });
    const match = findExactModelReferenceMatch("openrouter/anthropic/claude-sonnet-4", models);
    assert.equal(match?.model?.provider, "openrouter");
    assert.equal(match?.model?.id, "anthropic/claude-sonnet-4");
  });

  it("loads custom OpenAI-compatible models from MINI_AGENT_MODELS", () => {
    const env = {
      CUSTOM_LLM_KEY: "test",
      MINI_AGENT_MODELS: JSON.stringify([{
        provider: "local-gateway",
        id: "company-model-v1",
        baseUrl: "https://llm.example/v1",
        apiKeyEnv: "CUSTOM_LLM_KEY",
        input: ["text", "image"],
        contextWindow: 64000,
      }]),
    };
    const models = getAvailableModels(env);
    const custom = models.find((model) => model.provider === "local-gateway");
    assert.equal(custom?.id, "company-model-v1");
    assert.deepEqual(custom?.capabilities.input, ["text", "image"]);
    assert.equal(custom?.contextWindow, 64000);
    assert.equal(custom?.api, "openai-completions");
    assert.equal(custom?.protocol, "openai-compatible");
  });

  it("loads custom Anthropic Messages models from MINI_AGENT_MODELS", () => {
    const env = {
      CUSTOM_CLAUDE_KEY: "test",
      MINI_AGENT_MODELS: JSON.stringify([{
        provider: "company-claude",
        id: "claude-proxy",
        api: "anthropic-messages",
        baseUrl: "https://claude.internal/v1",
        apiKeyEnv: "CUSTOM_CLAUDE_KEY",
        reasoning: true,
        contextWindow: 200000,
        maxTokens: 16000,
        compat: { forceAdaptiveThinking: true, supportsTemperature: false },
        thinkingLevelMap: { xhigh: "xhigh", max: "max" },
      }]),
    };
    const custom = getAvailableModels(env).find((model) => model.id === "claude-proxy");
    assert.ok(custom);
    assert.equal(custom.api, "anthropic-messages");
    assert.equal(custom.protocol, "pi");
    assert.equal(custom.reasoning, true);
    assert.equal(custom.piModel?.api, "anthropic-messages");
    assert.equal(custom.piModel?.baseUrl, "https://claude.internal/v1");
    assert.equal(custom.piModel?.provider, "anthropic");
    assert.deepEqual(custom.compat, { forceAdaptiveThinking: true, supportsTemperature: false });
    assert.deepEqual(custom.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
  });

  it("parses per-model timeout overrides from MINI_AGENT_MODELS", () => {
    const env = {
      CUSTOM_LLM_KEY: "test",
      MINI_AGENT_MODELS: JSON.stringify([
        {
          provider: "slow-gateway",
          id: "slow-thinker",
          baseUrl: "https://slow.example/v1",
          apiKeyEnv: "CUSTOM_LLM_KEY",
          timeoutMs: 600_000,
          firstResponseTimeoutMs: 300_000,
          streamIdleTimeoutMs: 180_000,
        },
        {
          provider: "bad-gateway",
          id: "invalid-timeouts",
          baseUrl: "https://bad.example/v1",
          apiKeyEnv: "CUSTOM_LLM_KEY",
          timeoutMs: -5,
          streamIdleTimeoutMs: "not-a-number",
        },
      ]),
    };
    const slow = getAvailableModels(env).find((model) => model.provider === "slow-gateway");
    assert.equal(slow?.timeoutMs, 600_000);
    assert.equal(slow?.firstResponseTimeoutMs, 300_000);
    assert.equal(slow?.streamIdleTimeoutMs, 180_000);

    // Invalid values are dropped rather than poisoning the catalog.
    const bad = getAvailableModels(env).find((model) => model.provider === "bad-gateway");
    assert.equal(bad?.timeoutMs, undefined);
    assert.equal(bad?.firstResponseTimeoutMs, undefined);
    assert.equal(bad?.streamIdleTimeoutMs, undefined);
  });

  it("keeps custom model timeout values available to LLM config resolution", async () => {
    const originalModels = process.env.MINI_AGENT_MODELS;
    const originalKey = process.env.CUSTOM_LLM_KEY;
    process.env.CUSTOM_LLM_KEY = "test";
    process.env.MINI_AGENT_MODELS = JSON.stringify([{
      provider: "custom-timeout-gateway",
      id: "slow-custom-model",
      baseUrl: "https://slow.example/v1",
      apiKeyEnv: "CUSTOM_LLM_KEY",
      timeoutMs: 600_000,
      firstResponseTimeoutMs: 300_000,
      streamIdleTimeoutMs: 180_000,
    }]);

    try {
      const { makeLlmConfig, timeoutLimitForPhase } = await import("../src/llm/index.ts?t=" + Date.now());
      const config = makeLlmConfig({
        apiKey: "test",
        baseUrl: "https://slow.example/v1",
        model: "custom-timeout-gateway/slow-custom-model",
      });
      assert.equal(timeoutLimitForPhase(config, "total"), 600_000);
      assert.equal(timeoutLimitForPhase(config, "first_response"), 300_000);
      assert.equal(timeoutLimitForPhase(config, "stream_idle"), 180_000);
    } finally {
      if (originalModels === undefined) delete process.env.MINI_AGENT_MODELS;
      else process.env.MINI_AGENT_MODELS = originalModels;
      if (originalKey === undefined) delete process.env.CUSTOM_LLM_KEY;
      else process.env.CUSTOM_LLM_KEY = originalKey;
    }
  });

  it("searchModels returns all models for an empty query", () => {
      const all = getAllModels();
      assert.equal(searchModels("").length, all.length);
      assert.equal(searchModels("   ").length, all.length);
    });
  
    it("searchModels finds models by exact substring in id", () => {
      const results = searchModels("deepseek-v4");
      assert.ok(results.length >= 2);
      assert.ok(results.every((m) => m.id.toLowerCase().includes("deepseek-v4")));
    });
  
    it("searchModels finds models by provider substring", () => {
      const results = searchModels("anthropic");
      assert.ok(results.length > 0);
      assert.ok(results.every((m) => m.provider === "anthropic" || m.id.includes("anthropic") || m.name.toLowerCase().includes("anthropic")));
    });
  
    it("searchModels fuzzy-matches a typo ('agens' → agnes-ai models)", () => {
      const results = searchModels("agens");
      assert.ok(results.length > 0, "Expected fuzzy matches for 'agens'");
      assert.ok(results.some((m) => m.provider === "agnes-ai"), "Expected at least one agnes-ai model");
    });
  
    it("searchModels ranks exact prefix matches before fuzzy matches", () => {
      // 'deepseek' is a substring of 'deepseek-v4-flash' — should outrank anything fuzzy
      const results = searchModels("deepseek");
      assert.ok(results.length > 0);
      // All results that don't include 'deepseek' in id/name/provider should come after those that do
      const substringIdx = results.findIndex((m) => m.id.includes("deepseek") || m.provider.includes("deepseek"));
      assert.equal(substringIdx, 0, "Substring match should be ranked first");
    });
  
    it("searchModels returns empty for a completely unrelated query", () => {
      const results = searchModels("zzzzzzzzzzzzzzzzz");
      assert.equal(results.length, 0);
    });
  
    it("searchModels supports multi-word AND queries", () => {
      // Both 'deepseek' and 'flash' must appear
      const results = searchModels("deepseek flash");
      assert.ok(results.length > 0);
      assert.ok(results.every((m) =>
        (`${m.provider}/${m.id} ${m.name}`).toLowerCase().includes("flash") &&
        (`${m.provider}/${m.id} ${m.name}`).toLowerCase().includes("deepseek"),
      ));
  });
});
