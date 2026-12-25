import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearPersistedCustomProviderModelsOverride,
  customProviderModels,
  resolveModel,
} from "../src/models.ts";
import {
  loadLlmConfigFromEnv,
  makeLlmConfig,
  switchLlmModel,
  type LlmConfig,
} from "../src/llm/index.ts";
import { completeChat, streamChat } from "../src/llm/chat.ts";
import { deleteCustomProviderForPicker } from "../src/tui/features/model-profile/delete-custom-provider.ts";
import type { DeleteProfileState } from "../src/tui/features/model-profile/index.ts";
import type { CustomProviderProtocol } from "../src/profile-store.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import type { TuiAction } from "../src/tui/state.ts";

const envBackup = {
  MINI_AGENT_MODEL_CONFIG: process.env.MINI_AGENT_MODEL_CONFIG,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearPersistedCustomProviderModelsOverride();
}

afterEach(() => {
  restoreEnv();
});

function sseResponse(lines: string[]): Response {
  return new Response(`${lines.join("\n\n")}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function okResponseForUrl(url: string, init?: RequestInit): Response {
  if (url.endsWith("/chat/completions")) {
    if (!String(init?.body ?? "").includes('"stream":true')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ]);
  }
  if (url.endsWith("/responses")) {
    return sseResponse([
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","created_at":1,"status":"completed","model":"m","output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
    ]);
  }
  if (url.endsWith("/messages")) {
    return sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]);
  }
  throw new Error(`Unexpected URL: ${url}`);
}

async function collectStream(config: LlmConfig): Promise<AssistantMessage | undefined> {
  let final: AssistantMessage | undefined;
  for await (const event of streamChat(config, [{ role: "user", content: "ping" }])) {
    if (event.type === "completed") final = event.message;
    if (event.type === "error") throw event.error;
  }
  return final;
}

describe("keyless custom provider runtime", () => {
  it("switches to a keyless model without inheriting env or current API keys", () => {
    process.env.OPENAI_API_KEY = "env-openai-key";
    process.env.ANTHROPIC_API_KEY = "env-anthropic-key";
    const provider = {
      baseUrl: "http://127.0.0.1:11434/v1",
      protocol: "openai-completions" as const,
      apiKey: "",
      keyless: true,
      models: [{ id: "llama3", reasoning: false }],
    };
    const model = customProviderModels({ ollama: provider })[0]!;
    assert.equal(model.keyless, true);
    const current = makeLlmConfig({
      apiKey: "current-secret",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "custom/old-model",
    });
    const next = switchLlmModel(current, model);
    assert.equal(next.keyless, true);
    assert.equal(next.apiKey, "");

    const switchedAway = switchLlmModel(next, "deepseek/deepseek-chat", { apiKey: "ds-key" });
    assert.equal(switchedAway.keyless, undefined);
    assert.equal(switchedAway.apiKey, "ds-key");
  });

  it("loadLlmConfigFromEnv resolves a keyless profile with an empty apiKey", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mini-agent-keyless-env-"));
    const storePath = join(dir, "models.json");
    await writeFile(storePath, JSON.stringify({
      version: 1,
      activeProfile: "ollama",
      profiles: {
        ollama: {
          model: "ollama/llama3",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "",
          keyless: true,
          providerName: "ollama",
          protocol: "openai-completions",
        },
      },
      customProviders: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1",
          protocol: "openai-completions",
          apiKey: "",
          keyless: true,
          models: [{ id: "llama3" }],
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = storePath;
    process.env.OPENAI_API_KEY = "must-not-leak";
    const config = loadLlmConfigFromEnv();
    assert.equal(config.keyless, true);
    assert.equal(config.apiKey, "");
    assert.equal(config.baseUrl, "http://127.0.0.1:11434/v1");
  });

  it("omits Authorization headers on non-Pi chat completions when keyless", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      if (url.endsWith("/chat/completions") && init?.body && !String(init.body).includes('"stream":true')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return okResponseForUrl(url, init);
    }) as typeof fetch;
    try {
      const config: LlmConfig = {
        ...makeLlmConfig({ apiKey: "", baseUrl: "http://127.0.0.1:11434/v1", model: "llama3" }),
        keyless: true,
        apiKey: "should-still-not-be-sent",
      };
      await completeChat(config, [{ role: "user", content: "ping" }]);
      await collectStream(config);
      assert.equal(seen.length, 2);
      for (const request of seen) {
        assert.equal(request.headers.authorization, undefined);
        assert.equal(request.headers["x-api-key"], undefined);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  const protocols: CustomProviderProtocol[] = ["openai-completions", "openai-responses", "anthropic-messages"];
  for (const protocol of protocols) {
    const label = protocol === "openai-completions" ? `${protocol} (non-Pi fetch path)` : `${protocol} (Pi SDK path)`;
    it(`sends no auth headers through ${label} (complete + stream)`, async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return okResponseForUrl(url, init);
      }) as typeof fetch;
      try {
        process.env.OPENAI_API_KEY = "env-openai-must-not-leak";
        process.env.ANTHROPIC_API_KEY = "env-anthropic-must-not-leak";
        const provider = {
          baseUrl: protocol === "anthropic-messages"
            ? "http://127.0.0.1:11434"
            : "http://127.0.0.1:11434/v1",
          protocol,
          apiKey: "",
          keyless: true,
          models: [{ id: "local-test-model", reasoning: false }],
        };
        const providerName = `keyless-${protocol}`;
        const modelRef = customProviderModels({ [providerName]: provider })[0]!;
        assert.equal(modelRef.keyless, true);

        const model: LlmConfig = switchLlmModel(
          makeLlmConfig({ apiKey: "initial-key", baseUrl: "http://127.0.0.1:11434/v1", model: "custom/init" }),
          modelRef,
        );
        const messages: AgentMessage[] = [{ role: "user", content: "hello" }];
        await completeChat(model, messages);
        await collectStream(model);
        assert.ok(seenHeaders.length >= 2, `expected requests for ${protocol}`);
        for (const headers of seenHeaders) {
          assert.equal(headers.authorization, undefined, `${protocol} leaked authorization`);
          assert.equal(headers["x-api-key"], undefined, `${protocol} leaked x-api-key`);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  it("deleteCustomProviderForPicker removes provider, refreshes active LLM, and emits notice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mini-agent-keyless-delete-"));
    const storePath = join(dir, "models.json");
    await writeFile(storePath, JSON.stringify({
      version: 1,
      activeProfile: "linked",
      profiles: {
        linked: { model: "ollama/llama3", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", keyless: true, providerName: "ollama" },
      },
      customProviders: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1",
          protocol: "openai-completions",
          apiKey: "",
          keyless: true,
          models: [{ id: "llama3" }],
        },
      },
    }));
    process.env.MINI_AGENT_MODEL_CONFIG = storePath;
    process.env.OPENAI_API_KEY = "fallback-env-key";
    process.env.OPENAI_MODEL = "gpt-4o-mini";
    const actions: TuiAction[] = [];
    let currentLlm: LlmConfig = loadLlmConfigFromEnv();
    const state: DeleteProfileState = {
      llmRef: { current: currentLlm },
      historyRef: { current: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] as AgentMessage[] },
      setLlm: (next) => { currentLlm = next; },
      dispatch: (action) => { actions.push(action); },
      persistSession: async () => undefined,
    };
    const ok = await deleteCustomProviderForPicker("ollama", state);
    assert.equal(ok, true);
    assert.equal(currentLlm.keyless, undefined);
    assert.equal(currentLlm.apiKey, "fallback-env-key");
    assert.ok(actions.some((action) => action.type === "ADD_NOTICE" && action.title === "Custom provider deleted"));
    const remaining = resolveModel("ollama/llama3");
    assert.equal(remaining.keyless, undefined);
  });
});
