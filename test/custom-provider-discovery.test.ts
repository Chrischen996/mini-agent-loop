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
          {
            id: "model-c",
            top_provider: { context_length: 262144, max_completion_tokens: 32768 },
            architecture: { input_modalities: ["text", "image"] },
          },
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
      { id: "model-c", name: "model-c", contextWindow: 262144, maxTokens: 32768, input: ["text", "image"] },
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

  it("extracts reasoning and description-based limits and normalizes modality order", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        {
          id: "deepseek/deepseek-v4.1-flash-1214-free",
          name: "DeepSeek V4.1 Flash 1214 Free",
          description: "It has a 1,048,576-token context window and can produce up to 384,000 output tokens in a single response, and it accepts text and image input, returning text.",
          supported_parameters: ["reasoning", "reasoning_effort", "tools"],
          architecture: { input_modalities: ["file", "image", "text"] },
        },
        {
          id: "plain-model",
          max_completion_tokens: 8192,
          description: "Compact model with a 1M-token context.",
        },
      ],
    }), { status: 200 })) as typeof fetch;

    const models = await discoverCustomProviderModels("https://api.orcarouter.ai/v1", "openai-completions", "secret");
    assert.deepEqual(models, [
      {
        id: "deepseek/deepseek-v4.1-flash-1214-free",
        name: "DeepSeek V4.1 Flash 1214 Free",
        contextWindow: 1048576,
        maxTokens: 384000,
        input: ["text", "image"],
        reasoning: true,
      },
      {
        id: "plain-model",
        name: "plain-model",
        contextWindow: 1000000,
        maxTokens: 8192,
      },
    ]);
  });

  it("follows Anthropic model pagination with after_id", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      return new Response(JSON.stringify(url.includes("after_id=claude-a")
        ? { data: [{ id: "claude-b" }], has_more: false }
        : { data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" }), { status: 200 });
    }) as typeof fetch;

    const models = await discoverCustomProviderModels(
      "https://anthropic.example/v1",
      "anthropic-messages",
      "sk-ant",
    );
    assert.deepEqual(models.map((model) => model.id), ["claude-a", "claude-b"]);
    assert.deepEqual(requestedUrls, [
      "https://anthropic.example/v1/models",
      "https://anthropic.example/v1/models?after_id=claude-a",
    ]);
  });

  it("rejects invalid base URLs", async () => {
    await assert.rejects(
      discoverCustomProviderModels("ftp://gateway.example", "openai-completions", "key"),
      /http or https/,
    );
  });

  it("aborts an in-flight discovery request when the caller cancels", async () => {
    const controller = new AbortController();
    globalThis.fetch = ((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    })) as typeof fetch;

    const pending = discoverCustomProviderModels(
      "https://gateway.example/v1",
      "openai-completions",
      "key",
      controller.signal,
    );
    controller.abort();
    await assert.rejects(pending, /Model discovery was cancelled/);
  });

  it("cancels a response stream once it exceeds the size limit", async () => {
    let cancelled = false;
    const bytes = new TextEncoder().encode(`{"data":[{"id":"${"x".repeat(1_000_000)}"}]}`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

    await assert.rejects(
      discoverCustomProviderModels("https://gateway.example/v1", "openai-completions", "key"),
      /response is too large/,
    );
    assert.equal(cancelled, true);
  });
});
