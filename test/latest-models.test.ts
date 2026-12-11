import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getAllModels,
  getAvailableModels,
  resolveModel,
  searchModels,
} from "../src/models.ts";

describe("latest models", () => {
  it("registers the December 2026 model refresh", () => {
    const find = (provider: string, id: string) => getAllModels().find(
      (model) => model.provider === provider && model.id === id,
    );

    const astra = find("openai", "gpt-6.2-astra");
    assert.ok(astra);
    assert.equal(astra.name, "GPT-6.2 Astra");
    assert.equal(astra.api, "openai-responses");
    assert.equal(astra.baseUrl, "https://api.openai.com/v1");
    assert.deepEqual(astra.apiKeyEnv, ["OPENAI_API_KEY"]);
    assert.equal(astra.reasoning, true);
    assert.deepEqual(astra.capabilities.input, ["text", "image"]);
    assert.equal(astra.contextWindow, 1050000);
    assert.equal(astra.maxTokens, 128000);
    assert.deepEqual(astra.thinkingLevelMap, {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    assert.deepEqual(astra.cost, {
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
    });

    const sol = find("openai", "gpt-6.2-sol");
    assert.ok(sol);
    assert.equal(sol.name, "GPT-6.2 Sol");
    assert.deepEqual(sol.cost, {
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    });

    const codexAstra = find("openai-codex", "gpt-6.2-astra");
    assert.ok(codexAstra);
    assert.equal(codexAstra.api, "openai-codex-responses");
    assert.equal(codexAstra.baseUrl, "https://chatgpt.com/backend-api");
    assert.deepEqual(codexAstra.apiKeyEnv, ["OPENAI_CODEX_AUTH_JSON", "OPENAI_API_KEY"]);
    assert.equal(codexAstra.contextWindow, 1050000);
    assert.equal(codexAstra.maxTokens, 128000);

    const mythos = find("anthropic", "claude-mythos-52");
    assert.ok(mythos);
    assert.equal(mythos.name, "Claude Mythos 5.2");
    assert.equal(mythos.api, "anthropic-messages");
    assert.equal(mythos.contextWindow, 1000000);
    assert.equal(mythos.maxTokens, 128000);
    assert.deepEqual(mythos.capabilities.input, ["text", "image"]);
    assert.deepEqual(mythos.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
    assert.deepEqual(mythos.cost, {
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite: 10,
    });
    assert.equal(resolveModel("anthropic/claude-mythos-5.2").id, "claude-mythos-52");
    assert.equal(resolveModel("mythos-5.2").id, "claude-mythos-52");

    for (const provider of ["google", "google-vertex"] as const) {
      const neon = find(provider, "gemini-4-neon");
      assert.ok(neon, `Expected ${provider}/gemini-4-neon`);
      assert.equal(neon.name, "Gemini 4 Neon");
      assert.equal(neon.reasoning, true);
      assert.deepEqual(neon.capabilities.input, ["text", "image"]);
      assert.equal(neon.contextWindow, 1048576);
      assert.equal(neon.maxTokens, 65536);
      assert.deepEqual(neon.thinkingLevelMap, {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: null,
      });
    }

    for (const provider of ["minimax", "minimax-cn"] as const) {
      const minimax = find(provider, "MiniMax-M4");
      assert.ok(minimax, `Expected ${provider}/MiniMax-M4`);
      assert.equal(minimax.name, "MiniMax M4");
      assert.equal(minimax.api, "anthropic-messages");
      assert.equal(minimax.contextWindow, 1000000);
      assert.equal(minimax.maxTokens, 128000);
      assert.deepEqual(minimax.capabilities.input, ["text", "image"]);
      assert.deepEqual(minimax.thinkingLevelMap, {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      });
    }

    const qwenMax = find("qwen", "qwen4-max");
    assert.ok(qwenMax);
    assert.equal(qwenMax.contextWindow, 1000000);
    assert.equal(qwenMax.maxTokens, 131072);
    assert.deepEqual(qwenMax.capabilities.input, ["text", "image"]);

    const qwenOpen = find("qwen", "qwen4-35b-a3b");
    assert.ok(qwenOpen);
    assert.equal(qwenOpen.contextWindow, 1048576);
    assert.equal(qwenOpen.maxTokens, 262144);
    assert.deepEqual(qwenOpen.capabilities.input, ["text", "image"]);
    assert.equal(resolveModel("qwen/qwen4-35b-a3b").id, "qwen4-35b-a3b");

    for (const provider of ["zai", "zai-coding-cn"] as const) {
      const glm = find(provider, "glm-5.4");
      assert.ok(glm, `Expected ${provider}/glm-5.4`);
      assert.equal(glm.name, "GLM-5.4");
      assert.equal(glm.contextWindow, 1048576);
      assert.equal(glm.maxTokens, 131072);
      assert.deepEqual(glm.capabilities.input, ["text", "image"]);
      assert.deepEqual(glm.thinkingLevelMap, {
        minimal: null,
        low: "high",
        medium: "high",
        high: "high",
        max: "max",
      });
    }

    const ergo = find("amazon-bedrock", "amazon.ergo-1-0");
    assert.ok(ergo);
    assert.equal(ergo.name, "Amazon Ergo");
    assert.equal(ergo.api, "bedrock-converse-stream");
    assert.equal(ergo.contextWindow, 1000000);
    assert.equal(ergo.maxTokens, 128000);
    assert.deepEqual(ergo.capabilities.input, ["text"]);
    assert.deepEqual(ergo.cost, {
      input: 1,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
    });

    const muse = find("openrouter", "meta/muse-ember-1.1");
    assert.ok(muse);
    assert.equal(muse.name, "Meta: Muse Ember 1.1");
    assert.equal(muse.contextWindow, 1048576);
    assert.equal(muse.maxTokens, 943718);
    assert.deepEqual(muse.capabilities.input, ["text", "image"]);
    assert.deepEqual(muse.cost, {
      input: 0.07,
      output: 0.35,
      cacheRead: 0.004,
      cacheWrite: 0.125,
    });

    const available = getAvailableModels({
      OPENAI_API_KEY: "test",
      ANTHROPIC_API_KEY: "test",
      GEMINI_API_KEY: "test",
      GOOGLE_CLOUD_PROJECT: "test",
      MINIMAX_API_KEY: "test",
      MINIMAX_CN_API_KEY: "test",
      DASHSCOPE_API_KEY: "test",
      ZAI_API_KEY: "test",
      ZAI_CODING_CN_API_KEY: "test",
      AWS_REGION: "us-east-1",
      OPENROUTER_API_KEY: "test",
    });
    for (const [provider, id] of [
      ["openai", "gpt-6.2-astra"],
      ["openai-codex", "gpt-6.2-sol"],
      ["anthropic", "claude-mythos-52"],
      ["google", "gemini-4-neon"],
      ["google-vertex", "gemini-4-neon"],
      ["minimax", "MiniMax-M4"],
      ["minimax-cn", "MiniMax-M4"],
      ["qwen", "qwen4-max"],
      ["qwen", "qwen4-35b-a3b"],
      ["zai", "glm-5.4"],
      ["zai-coding-cn", "glm-5.4"],
      ["amazon-bedrock", "amazon.ergo-1-0"],
      ["openrouter", "meta/muse-ember-1.1"],
    ] as const) {
      assert.ok(
        available.some((model) => model.provider === provider && model.id === id),
        `Expected ${provider}/${id} to be available with its provider credential`,
      );
    }

    for (const query of ["gpt-6.2", "mythos", "neon", "minimax-m4", "qwen4", "glm-5.4", "ergo", "muse-ember-1.1"]) {
      assert.ok(searchModels(query).length > 0, `Expected search results for ${query}`);
    }
  });

  it("registers Grok 4.7 Fast on the xAI catalog", () => {
    const model = getAllModels().find(
      (item) => item.provider === "xai" && item.id === "grok-4.7-build-fast",
    );
    assert.ok(model);
    assert.equal(model.name, "Grok 4.7 Fast");
    assert.equal(model.api, "openai-completions");
    assert.equal(model.baseUrl, "https://api.x.ai/v1");
    assert.deepEqual(model.apiKeyEnv, ["XAI_API_KEY"]);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.capabilities.input, ["text", "image"]);
    assert.equal(model.capabilities.tools, true);
    assert.equal(model.contextWindow, 500000);
    assert.equal(model.maxTokens, 500000);
    assert.deepEqual(model.cost, {
      input: 2,
      output: 6,
      cacheRead: 0.5,
      cacheWrite: 0,
    });

    assert.equal(resolveModel("xai/grok-4.7-build-fast").id, "grok-4.7-build-fast");
    assert.equal(resolveModel("grok-4.7-fast").id, "grok-4.7-build-fast");
    assert.ok(searchModels("grok-4.7-build-fast").some(
      (item) => item.provider === "xai" && item.id === "grok-4.7-build-fast",
    ));
    assert.ok(getAvailableModels({ XAI_API_KEY: "test" }).some(
      (item) => item.provider === "xai" && item.id === "grok-4.7-build-fast",
    ));
  });
});
