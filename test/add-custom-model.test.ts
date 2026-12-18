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
import { activateProfile, saveProfile } from "../src/profile-store.ts";
import { loadLlmConfigFromEnv } from "../src/llm/index.ts";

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
});
