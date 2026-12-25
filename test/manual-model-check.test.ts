import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  rankManualModelSuggestions,
  resolveManualModelId,
} from "../src/tui/features/model-profile/manual-model-check.ts";

describe("manual custom model id resolution", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it("keeps a gateway namespace when it matches the provider id", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{
        id: "deepseek/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        context_length: 1048576,
        supported_parameters: ["reasoning", "tools"],
        architecture: { input_modalities: ["text", "image"] },
      }],
    }), { status: 200 })) as typeof fetch;

    const resolved = await resolveManualModelId({
      provider: "deepseek",
      baseUrl: "https://api.orcarouter.ai/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "deepseek/deepseek-v4.1-flash",
    });

    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(resolved.source, "gateway");
    assert.equal(resolved.model.id, "deepseek/deepseek-v4.1-flash");
    assert.equal(resolved.resolvedFrom, undefined);
    assert.equal(resolved.model.contextWindow, 1048576);
    assert.equal(resolved.model.reasoning, true);
    assert.deepEqual(resolved.model.input, ["text", "image"]);
  });

  it("auto-corrects a unique bare model id to the gateway's namespaced id", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "deepseek/deepseek-v4.1-flash-1214-free", name: "DeepSeek Free" },
        { id: "z-ai/glm-5.3-flash-free", name: "GLM Free" },
      ],
    }), { status: 200 })) as typeof fetch;

    const resolved = await resolveManualModelId({
      provider: "orcarouter",
      baseUrl: "https://api.orcarouter.ai/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "deepseek-v4.1-flash-1214-free",
    });

    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(resolved.model.id, "deepseek/deepseek-v4.1-flash-1214-free");
    assert.equal(resolved.resolvedFrom, "deepseek-v4.1-flash-1214-free");
  });

  it("strips a pasted provider reference when the gateway lists the bare id", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ id: "deepseek-v4.1-flash" }],
    }), { status: 200 })) as typeof fetch;

    const resolved = await resolveManualModelId({
      provider: "deepseek",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "deepseek/deepseek-v4.1-flash",
    });

    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(resolved.model.id, "deepseek-v4.1-flash");
    assert.equal(resolved.resolvedFrom, "deepseek/deepseek-v4.1-flash");
  });

  it("rejects ambiguous basename matches and ranks close suggestions", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "alpha/shared-model" },
        { id: "beta/shared-model" },
        { id: "alpha/other-model" },
      ],
    }), { status: 200 })) as typeof fetch;

    const ambiguous = await resolveManualModelId({
      provider: "router",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "shared-model",
    });
    assert.equal(ambiguous.ok, false);
    if (ambiguous.ok) return;
    assert.match(ambiguous.error, /matches multiple gateway models/);
    assert.match(ambiguous.error, /alpha\/shared-model/);
    assert.match(ambiguous.error, /beta\/shared-model/);

    assert.deepEqual(
      rankManualModelSuggestions("other_modle", [
        { id: "unrelated/thing" },
        { id: "alpha/other-model" },
        { id: "gamma/other-models" },
      ]),
      ["alpha/other-model", "gamma/other-models"],
    );
  });

  it("falls back to the legacy manual id when /models returns HTTP 404", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;

    const resolved = await resolveManualModelId({
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "team/private-model",
    });

    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.equal(resolved.source, "manual-fallback");
    assert.equal(resolved.model.id, "private-model");
    assert.equal(resolved.fallbackReason, "HTTP 404");
  });

  it("does not send auth headers for keyless gateway checks", async () => {
    let headers: Record<string, string> | undefined;
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: "local-model" }] }), { status: 200 });
    }) as typeof fetch;

    const resolved = await resolveManualModelId({
      provider: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      protocol: "openai-completions",
      apiKey: "",
      keyless: true,
      modelId: "local-model",
    });

    assert.equal(resolved.ok, true);
    assert.equal(headers?.authorization, undefined);
  });

  it("saves verbatim with a leading ! and propagates caller cancellation", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;
    const forced = await resolveManualModelId({
      provider: "deepseek",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "!deepseek/deepseek-v4.1-flash",
    });
    assert.equal(forced.ok, true);
    if (!forced.ok) return;
    assert.equal(fetchCalls, 0);
    assert.equal(forced.model.id, "deepseek/deepseek-v4.1-flash");
    assert.equal(forced.fallbackReason, "saved verbatim with '!'");

    const controller = new AbortController();
    globalThis.fetch = ((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    })) as typeof fetch;
    const pending = resolveManualModelId({
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "secret",
      modelId: "model-a",
    }, controller.signal);
    controller.abort();
    await assert.rejects(pending, /Model discovery was cancelled/);
  });
});
