import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { discoverCustomProviderModels } from "../src/custom-provider-discovery.ts";

describe("custom provider model discovery", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it("discovers OpenAI-compatible models and normalizes metadata", async () => {
    let requestedUrl = "";
    let authorization = "";
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      authorization = String((init?.headers as Record<string, string>).authorization ?? "");
      return new Response(JSON.stringify({
        data: [
          { id: "model-a", name: "Model A", context_length: 128000, max_tokens: 16384, input_modalities: ["text", "image"] },
          { id: "model-b", display_name: "Model B" },
          { id: "model-a", name: "Duplicate" },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const models = await discoverCustomProviderModels("https://gateway.example/v1/", "openai-completions", "secret");
    assert.equal(requestedUrl, "https://gateway.example/v1/models");
    assert.equal(authorization, "Bearer secret");
    assert.deepEqual(models, [
      { id: "model-a", name: "Model A", contextWindow: 128000, maxTokens: 16384, input: ["text", "image"] },
      { id: "model-b", name: "Model B" },
    ]);
  });

  it("uses Anthropic headers and /v1/models for Anthropic gateways", async () => {
    let requestedUrl = "";
    let apiKey = "";
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      apiKey = String((init?.headers as Record<string, string>)["x-api-key"] ?? "");
      return new Response(JSON.stringify({ data: [{ id: "claude-like" }] }), { status: 200 });
    }) as typeof fetch;

    const models = await discoverCustomProviderModels("https://anthropic.example", "anthropic-messages", "sk-ant");
    assert.equal(requestedUrl, "https://anthropic.example/v1/models");
    assert.equal(apiKey, "sk-ant");
    assert.deepEqual(models, [{ id: "claude-like", name: "claude-like" }]);
  });

  it("rejects invalid base URLs", async () => {
    await assert.rejects(
      discoverCustomProviderModels("ftp://gateway.example", "openai-completions", "key"),
      /http or https/,
    );
  });
});
