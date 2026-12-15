import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  INITIAL_CUSTOM_MODEL_SETUP,
  parseReasoningChoice,
  parseThinkingLevel,
  saveDiscoveredCustomProvider,
} from "../src/tui/features/model-profile/add-custom-model.ts";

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
    const stored = JSON.parse(await readFile(configPath, "utf8")) as {
      customProviders: Record<string, {
        compat?: { supportsReasoningEffort?: boolean };
        models: Array<{ reasoning?: boolean; reasoningEfforts?: Record<string, string | null>; defaultThinkingLevel?: string }>;
      }>;
    };
    const provider = stored.customProviders.team;
    assert.equal(provider.compat?.supportsReasoningEffort, true);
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
});
