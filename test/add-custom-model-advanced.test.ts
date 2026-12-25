/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import React from "react";
import { Text } from "ink";
import {
  INITIAL_CUSTOM_MODEL_SETUP,
  THINKING_FORMAT_CHOICE_OPTIONS,
  customModelChoiceOptions,
  customModelPromptPlaceholder,
  customModelSummaryLines,
  customModelTextHint,
  defaultChoiceIndex,
  discoverCustomProviderModelDefs,
  isKeylessApiKeyInput,
  parseCustomModelCapabilities,
  parseReasoningEffortSupport,
  parseTargetModelChoice,
  parseThinkingFormat,
  saveDiscoveredCustomProvider,
} from "../src/tui/features/model-profile/add-custom-model.ts";
import { useAddCustomModel } from "../src/tui/features/model-profile/index.ts";
import type { CustomModelSetupState } from "../src/tui/types.ts";
import { autocompleteRenderLines } from "../src/tui/terminal-overlay-lines.ts";
import { promptPlaceholder } from "../src/tui/input-utils.ts";
import { resolvePromptSubmit } from "../src/tui/session/prompt-submit.ts";
import { loadProfileStore, saveCustomProvider, saveProfile } from "../src/profile-store.ts";

const { render } = await import("ink-testing-library");

type WizardHook = ReturnType<typeof useAddCustomModel>;
type Notice = { title: string; text: string };

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check() && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(check(), "Condition was not met before timeout");
}

function mountWizard(onSaved: (name: string) => void | Promise<void> = () => {}) {
  const saved: string[] = [];
  const notices: Notice[] = [];
  let currentInput = "";
  let currentMode: string | null = null;
  const controls: {
    hook: () => WizardHook;
    saved: string[];
    notices: Notice[];
    input: () => string;
    mode: () => string | null;
    close: () => void;
  } = {
    hook: () => { throw new Error("Harness not mounted"); },
    saved,
    notices,
    input: () => currentInput,
    mode: () => currentMode,
    close: () => {},
  };
  function Harness() {
    const hook = useAddCustomModel({
      setAcMode: (mode) => { currentMode = mode; },
      setInput: (value) => { currentInput = value; },
      dispatch: (action) => {
        if (action.type === "ADD_NOTICE") notices.push({ title: action.title ?? "", text: action.text });
      },
      onSaved: (name) => {
        saved.push(name);
        return onSaved(name);
      },
    });
    controls.hook = () => hook;
    return React.createElement(Text, null, hook.customModelSetup?.field ?? "none");
  }
  const view = render(React.createElement(Harness));
  controls.close = () => {
    view.unmount();
    view.cleanup();
  };
  return controls;
}

function overlayLines(setup: CustomModelSetupState, maxItems?: number): string[] {
  return autocompleteRenderLines({
    mode: "custom-model-setup",
    index: 0,
    commands: [],
    files: [],
    models: [],
    sessions: [],
    modelContextWindows: {},
    modelQuery: "",
    fileFragment: "",
    sessionLoading: false,
    customModelSetup: setup,
  } as never, maxItems === undefined ? undefined : { maxItems }).map((row) => row.text);
}

describe("advanced add-custom-model wizard", () => {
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

  async function useTempStore(initial: Record<string, unknown> = { version: 1, activeProfile: null, profiles: {} }): Promise<string> {
    root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-wizard-adv-"));
    const configPath = path.join(root, "models.json");
    await writeFile(configPath, JSON.stringify(initial));
    process.env.MINI_AGENT_MODEL_CONFIG = configPath;
    return configPath;
  }

  it("recognizes keyless API key tokens case-insensitively and renders none (no auth)", async () => {
    for (const token of ["none", "NONE", "Keyless", "no-key"]) {
      assert.equal(isKeylessApiKeyInput(token), true, token);
    }
    assert.equal(isKeylessApiKeyInput("sk-none"), false);
    assert.equal(isKeylessApiKeyInput(""), false);

    await useTempStore();
    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      await controls.hook().submitCustomModel("local-llm");
      await controls.hook().submitCustomModel("http://127.0.0.1:11434/v1");
      await controls.hook().submitCustomModel("");
      assert.equal(controls.hook().customModelSetup?.field, "apiKey");
      assert.match(
        controls.hook().customModelSetup?.error ?? "",
        /API key is required \(or type 'none' for a local gateway without authentication\)\./,
      );

      await controls.hook().submitCustomModel("No-Key");
      assert.equal(controls.hook().customModelSetup?.keyless, true);
      assert.equal(controls.hook().customModelSetup?.apiKey, "");
      assert.equal(controls.hook().customModelSetup?.field, "protocol");

      const summaryTexts = customModelSummaryLines({ ...controls.hook().customModelSetup!, field: "modelId" }).map((line) => line.text);
      assert.ok(summaryTexts.includes("API key: none (no auth)"), summaryTexts.join("\n"));
      const headless = overlayLines({ ...controls.hook().customModelSetup!, field: "modelId" });
      assert.ok(headless.includes("API key: none (no auth)"));

      await controls.hook().submitCustomModel("openai");
      await controls.hook().submitCustomModel("local-model");
      await controls.hook().submitCustomModel("no");
      assert.equal(controls.hook().customModelSetup?.field, "capabilities");
      await controls.hook().submitCustomModel("");
      await controls.hook().submitCustomModel("Local Gateway");
      await waitForCondition(() => controls.saved.length === 1);

      assert.equal(controls.saved[0], "Local Gateway");
      const store = await loadProfileStore();
      const provider = store.customProviders?.["local-llm"];
      assert.equal(provider?.keyless, true);
      assert.equal(provider?.apiKey, "");
      assert.equal(provider?.displayName, "Local Gateway");
      const profile = store.profiles["Local Gateway"];
      assert.equal(profile?.keyless, true);
      assert.equal(profile?.apiKey, "");
      assert.equal(profile?.providerName, "local-llm");
      assert.equal(profile?.model, "local-llm/local-model");
      assert.equal(store.activeProfile, "Local Gateway");
    } finally {
      controls.close();
    }
  });

  it("resets keyless on Base URL re-entry and enforces keyless conflict checks", async () => {
    await useTempStore();
    await saveCustomProvider("local", {
      baseUrl: "http://127.0.0.1:8000/v1",
      protocol: "openai-completions",
      apiKey: "",
      keyless: true,
      models: [{ id: "m1" }],
    });

    await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "local",
      baseUrl: "http://127.0.0.1:8000/v1",
      keyless: true,
      apiKey: "",
      modelId: "m2",
    });
    assert.equal((await loadProfileStore()).customProviders?.local?.keyless, true);

    await assert.rejects(
      saveDiscoveredCustomProvider({
        ...INITIAL_CUSTOM_MODEL_SETUP,
        provider: "local",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "secret",
        modelId: "m3",
      }),
      /already exists with different connection settings/,
    );

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      await controls.hook().submitCustomModel("local");
      await controls.hook().submitCustomModel("http://127.0.0.1:8000/v1");
      await controls.hook().submitCustomModel("none");
      assert.equal(controls.hook().customModelSetup?.keyless, true);
      // Re-enter Base URL via a fresh provider step resets keyless to false.
      controls.hook().cancelAddCustomModel();
      controls.hook().startAddCustomModel();
      await controls.hook().submitCustomModel("other-local");
      await controls.hook().submitCustomModel("http://127.0.0.1:8001/v1");
      assert.equal(controls.hook().customModelSetup?.keyless, false);
    } finally {
      controls.close();
    }
  });

  it("parses capabilities input and rejects invalid values", () => {
    assert.deepEqual(parseCustomModelCapabilities(""), { ok: true, value: {} });
    assert.deepEqual(parseCustomModelCapabilities("  "), { ok: true, value: {} });
    assert.deepEqual(parseCustomModelCapabilities("262144,32768"), {
      ok: true,
      value: { contextWindow: 262144, maxTokens: 32768 },
    });
    assert.deepEqual(parseCustomModelCapabilities("262144 32768 Image"), {
      ok: true,
      value: { contextWindow: 262144, maxTokens: 32768, imageInput: true },
    });
    assert.deepEqual(parseCustomModelCapabilities("image"), { ok: true, value: { imageInput: true } });
    assert.deepEqual(parseCustomModelCapabilities("text"), { ok: true, value: { imageInput: false } });
    assert.deepEqual(parseCustomModelCapabilities("65536"), { ok: true, value: { contextWindow: 65536 } });

    for (const bad of ["abc", "0,100", "-5,100", "12.5,10", "1000,1000", "1000,2000", "1,2,3,4", "1,2,3"]) {
      const result = parseCustomModelCapabilities(bad);
      assert.equal(result.ok, false, `Expected "${bad}" to fail`);
      if (!result.ok) assert.ok(result.error.length > 0);
    }
  });

  it("applies explicit capability overrides and preserves discovered/existing metadata otherwise", async () => {
    await useTempStore();
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "m1", context_length: 64000, max_tokens: 4096, architecture: { input_modalities: ["text", "image"] } },
        { id: "m2", context_length: 32000 },
      ],
    }), { status: 200 })) as typeof fetch;

    const result = await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "cap-gw",
      baseUrl: "https://cap.example/v1",
      apiKey: "k",
      contextWindow: 200000,
      imageInput: true,
    }, { selectedModelIds: ["m1"] });
    assert.deepEqual(result.models, ["cap-gw/m1"]);
    assert.deepEqual(result.selectedModels, ["cap-gw/m1"]);
    assert.deepEqual(result.profileNames, ["cap-gw-m1"]);
    const stored = await loadProfileStore();
    const models = stored.customProviders?.["cap-gw"]?.models ?? [];
    assert.equal(models.length, 2, "all discovered models stay in provider catalog");
    assert.equal(models[0]?.contextWindow, 200000);
    assert.equal(models[0]?.maxTokens, 4096, "unoverridden maxTokens keeps discovered value");
    assert.deepEqual(models[0]?.input, ["text", "image"]);
    assert.equal(models[1]?.contextWindow, 200000);
    assert.deepEqual(models[1]?.input, ["text", "image"]);

    await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "cap-gw",
      baseUrl: "https://cap.example/v1",
      apiKey: "k",
      modelId: "m1",
    });
    const again = (await loadProfileStore()).customProviders?.["cap-gw"]?.models.find((m) => m.id === "m1");
    assert.equal(again?.contextWindow, 200000);
    assert.deepEqual(again?.input, ["text", "image"]);
  });

  it("verifies a manual model id, corrects its namespace, and prefills gateway metadata", async () => {
    await useTempStore();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({
        data: [{
          id: "deepseek/deepseek-v4.1-flash-1214-free",
          context_length: 1048576,
          max_tokens: 32768,
          architecture: { input_modalities: ["text", "image"] },
          supported_parameters: ["reasoning_effort"],
        }],
      }), { status: 200 });
    }) as typeof fetch;

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["manual-gw", "https://manual.example/v1", "secret", "openai"]) {
        await controls.hook().submitCustomModel(value);
      }
      await controls.hook().submitCustomModel("deepseek-v4.1-flash-1214-free");
      await waitForCondition(() => controls.hook().customModelSetup?.field === "reasoning");

      const resolved = controls.hook().customModelSetup!;
      assert.equal(resolved.modelId, "deepseek/deepseek-v4.1-flash-1214-free");
      assert.equal(resolved.manualModelSource, "gateway");
      assert.equal(resolved.manualModelResolvedFrom, "deepseek-v4.1-flash-1214-free");
      assert.equal(resolved.reasoning, true);
      assert.ok(resolved.reasoningLevels.includes("high"));
      assert.equal(resolved.manualModelDef?.contextWindow, 1048576);
      assert.equal(resolved.manualModelDef?.maxTokens, 32768);
      assert.deepEqual(resolved.manualModelDef?.input, ["text", "image"]);
      assert.equal(fetchCount, 1);

      await controls.hook().submitCustomModel("yes");
      await controls.hook().submitCustomModel("high");
      await controls.hook().submitCustomModel("");
      await controls.hook().submitCustomModel("default");
      await controls.hook().submitCustomModel("auto");
      await controls.hook().submitCustomModel("DeepSeek Free");
      await waitForCondition(() => controls.saved.length === 1);

      assert.equal(fetchCount, 1, "saving reuses the verified model definition");
      const store = await loadProfileStore();
      const provider = store.customProviders?.["manual-gw"];
      const model = provider?.models.find((candidate) => candidate.id === "deepseek/deepseek-v4.1-flash-1214-free");
      assert.equal(model?.contextWindow, 1048576);
      assert.equal(model?.maxTokens, 32768);
      assert.deepEqual(model?.input, ["text", "image"]);
      assert.equal(model?.reasoning, true);
      assert.ok(model?.reasoningEfforts);
      assert.equal(model.reasoningEfforts.high, "high");
      assert.equal(store.profiles["DeepSeek Free"]?.model, "manual-gw/deepseek/deepseek-v4.1-flash-1214-free");
      assert.equal(controls.notices.length, 1);
      assert.match(controls.notices[0]!.text, /1 model\(s\) verified against \/models/);
      assert.match(controls.notices[0]!.text, /Model id resolved via \/models: deepseek\/deepseek-v4\.1-flash-1214-free/);
    } finally {
      controls.close();
    }
  });

  it("falls back to a manual save with a visible reason when /models is unavailable", async () => {
    await useTempStore();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response("missing", { status: 404 });
    }) as typeof fetch;

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["fallback-gw", "https://fallback.example/v1", "secret", "openai"]) {
        await controls.hook().submitCustomModel(value);
      }
      await controls.hook().submitCustomModel("offline-model");
      await waitForCondition(() => controls.hook().customModelSetup?.field === "reasoning");

      const resolved = controls.hook().customModelSetup!;
      assert.equal(resolved.modelId, "offline-model");
      assert.equal(resolved.manualModelSource, "manual-fallback");
      assert.equal(resolved.manualModelFallbackReason, "HTTP 404");

      await controls.hook().submitCustomModel("no");
      await controls.hook().submitCustomModel("");
      await controls.hook().submitCustomModel("");
      await waitForCondition(() => controls.saved.length === 1);

      assert.equal(fetchCount, 1);
      const provider = (await loadProfileStore()).customProviders?.["fallback-gw"];
      assert.equal(provider?.models[0]?.id, "offline-model");
      assert.equal(controls.notices.length, 1);
      assert.match(controls.notices[0]!.text, /saved without \/models verification\./);
      assert.match(controls.notices[0]!.text, /not checked against \/models \(HTTP 404\)/);
    } finally {
      controls.close();
    }
  });

  it("keeps the model-id step and typed input after a gateway validation error", async () => {
    await useTempStore();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({
        data: [{ id: "deepseek/deepseek-v4.1-flash-1214-free" }],
      }), { status: 200 });
    }) as typeof fetch;

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["retry-gw", "https://retry.example/v1", "secret", "openai"]) {
        await controls.hook().submitCustomModel(value);
      }
      const mistyped = "deepseek-v4.1-flash-1215-free";
      await controls.hook().submitCustomModel(mistyped);
      await waitForCondition(() => controls.hook().customModelSetup?.error !== undefined);

      const failed = controls.hook().customModelSetup!;
      assert.equal(failed.field, "modelId");
      assert.equal(failed.saving, false);
      assert.equal(failed.modelId, mistyped);
      assert.equal(controls.input(), mistyped);
      assert.match(failed.error ?? "", /Did you mean: deepseek\/deepseek-v4\.1-flash-1214-free/);
      assert.equal(controls.saved.length, 0);

      await controls.hook().submitCustomModel("deepseek/deepseek-v4.1-flash-1214-free");
      await waitForCondition(() => controls.hook().customModelSetup?.field === "reasoning");
      assert.equal(controls.hook().customModelSetup?.error, undefined);
      assert.equal(fetchCount, 2);
    } finally {
      controls.close();
    }
  });

  it("shows thinkingFormat and reasoningEffortSupport pickers only for openai-completions with reasoning", async () => {
    assert.deepEqual(
      THINKING_FORMAT_CHOICE_OPTIONS.map((option) => option.value),
      ["default", "openai", "deepseek", "openrouter", "qwen", "qwen-chat-template", "zai", "together", "string-thinking", "ant-ling"],
    );
    assert.equal(parseThinkingFormat("default"), undefined);
    assert.equal(parseThinkingFormat("QWEN"), "qwen");
    assert.equal(parseThinkingFormat("chat-template"), null);
    assert.equal(parseReasoningEffortSupport("yes"), "yes");
    assert.equal(parseReasoningEffortSupport("true"), "yes");
    assert.equal(parseReasoningEffortSupport("false"), "no");
    assert.equal(parseReasoningEffortSupport("default"), "auto");
    assert.equal(parseReasoningEffortSupport("weird"), null);

    await useTempStore();
    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["adv-gw", "https://adv.example/v1", "key", "openai", "m1", "yes"]) {
        await controls.hook().submitCustomModel(value);
      }
      assert.equal(controls.hook().customModelSetup?.field, "thinkingLevel");
      await controls.hook().submitCustomModel("high");
      assert.equal(controls.hook().customModelSetup?.field, "capabilities");
      await controls.hook().submitCustomModel("262144,32768,image");
      assert.equal(controls.hook().customModelSetup?.field, "thinkingFormat");
      assert.equal(defaultChoiceIndex(controls.hook().customModelSetup!), 0);

      controls.hook().moveCustomModelChoice(2);
      const formatDecision = resolvePromptSubmit({
        value: "",
        acMode: "custom-model-setup",
        acIndex: 0,
        modelPickerSection: "catalog",
        cmdCandidates: [],
        configuredModelCandidates: [],
        modelCandidates: [],
        diffFiles: [],
        customModelSetup: controls.hook().customModelSetup,
      });
      assert.deepEqual(formatDecision, { kind: "submit", value: "deepseek", recordHistory: false });
      assert.ok(overlayLines(controls.hook().customModelSetup!).includes("Thinking format"));

      await controls.hook().submitCustomModel("deepseek");
      assert.equal(controls.hook().customModelSetup?.field, "reasoningEffortSupport");
      const effortRows = overlayLines(controls.hook().customModelSetup!);
      assert.ok(effortRows.includes("Reasoning effort support"));
      assert.ok(effortRows.some((row) => row.includes("Auto-detect  Use the gateway's detected default")));

      await controls.hook().submitCustomModel("yes");
      assert.equal(controls.hook().customModelSetup?.field, "displayName");
      await controls.hook().submitCustomModel("Adv");
      await waitForCondition(() => controls.saved.length === 1);

      const provider = (await loadProfileStore()).customProviders?.["adv-gw"];
      assert.equal(provider?.compat?.thinkingFormat, "deepseek");
      assert.equal(provider?.compat?.supportsReasoningEffort, true);
      assert.deepEqual(provider?.models[0]?.compat, { thinkingFormat: "deepseek", supportsReasoningEffort: true });
      assert.equal(provider?.models[0]?.contextWindow, 262144);
      assert.equal(provider?.models[0]?.maxTokens, 32768);
      assert.deepEqual(provider?.models[0]?.input, ["text", "image"]);

      controls.hook().startAddCustomModel();
      for (const value of ["anth-gw", "https://anth.example/v1", "key", "anthropic", "m1", "yes"]) {
        await controls.hook().submitCustomModel(value);
      }
      await controls.hook().submitCustomModel("high");
      await controls.hook().submitCustomModel("");
      assert.equal(controls.hook().customModelSetup?.field, "displayName");
      await controls.hook().submitCustomModel("");
      await waitForCondition(() => controls.saved.length === 2);
      const anthProvider = (await loadProfileStore()).customProviders?.["anth-gw"];
      assert.equal(anthProvider?.compat, undefined);
      assert.equal(anthProvider?.models[0]?.compat, undefined);
    } finally {
      controls.close();
    }
  });

  it("routes non-reasoning models through capabilities straight to displayName", async () => {
    await useTempStore();
    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["plain-gw", "https://plain.example/v1", "key", "responses", "m1", "no"]) {
        await controls.hook().submitCustomModel(value);
      }
      assert.equal(controls.hook().customModelSetup?.field, "capabilities");
      await controls.hook().submitCustomModel("bad");
      assert.equal(controls.hook().customModelSetup?.field, "capabilities");
      assert.match(controls.hook().customModelSetup?.error ?? "", /Invalid capability token/);
      await controls.hook().submitCustomModel("");
      assert.equal(controls.hook().customModelSetup?.field, "displayName");
      await controls.hook().submitCustomModel("");
      await waitForCondition(() => controls.saved.length === 1);
      assert.equal(controls.saved[0], "plain-gw-m1");
      const profile = (await loadProfileStore()).profiles["plain-gw-m1"];
      assert.equal(profile?.providerName, "plain-gw");
      assert.equal(profile?.model, "plain-gw/m1");
    } finally {
      controls.close();
    }
  });

  it("discovers multiple models once, activates the user-chosen second model, and keeps others in provider", async () => {
    const configPath = await useTempStore();
    let fetchCount = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCount += 1;
      const headers = new Headers(init?.headers);
      assert.equal(headers.has("authorization"), false, "keyless discovery omits authorization header");
      return new Response(JSON.stringify({
        data: [
          { id: "alpha", context_length: 32000, max_tokens: 2048 },
          { id: "beta", context_length: 128000, max_tokens: 8192 },
          { id: "gamma", context_length: 65536 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const onSavedNames: string[] = [];
    const controls = mountWizard((name) => { onSavedNames.push(name); });
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["multi-gw", "http://127.0.0.1:9000/v1", "none", "chat", "", "no", "", "Multi Gateway"]) {
        await controls.hook().submitCustomModel(value);
      }
      await waitForCondition(() => controls.hook().customModelSetup?.field === "targetModel");

      assert.equal(fetchCount, 1, "discovery hits /models once before target selection");
      const state = controls.hook().customModelSetup!;
      assert.deepEqual(state.discoveredModels, ["alpha", "beta", "gamma"]);
      assert.equal(state.targetModel, "alpha");
      assert.deepEqual(customModelChoiceOptions(state).map((option) => option.label), ["alpha", "beta", "gamma"]);
      const lines = overlayLines(state);
      assert.ok(lines.some((row) => row.includes("Choose target model")));
      assert.ok(lines.some((row) => row.includes("❯ alpha")));
      assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { version: 1, activeProfile: null, profiles: {} });

      controls.hook().moveCustomModelChoice(1);
      const moved = controls.hook().customModelSetup!;
      assert.equal(moved.choiceIndex, 1);
      const decision = resolvePromptSubmit({
        value: "",
        acMode: "custom-model-setup",
        acIndex: 0,
        modelPickerSection: "catalog",
        cmdCandidates: [],
        configuredModelCandidates: [],
        modelCandidates: [],
        diffFiles: [],
        customModelSetup: moved,
      });
      assert.deepEqual(decision, { kind: "submit", value: "beta", recordHistory: false });
      await controls.hook().submitCustomModel("beta");
      await waitForCondition(() => controls.saved.length === 1);

      assert.equal(fetchCount, 1, "targetModel confirmation must reuse cached model definitions");
      assert.deepEqual(onSavedNames, ["Multi Gateway"]);

      const stored = await loadProfileStore();
      assert.equal(stored.activeProfile, "Multi Gateway");
      assert.equal(Object.keys(stored.profiles).length, 1, "single targetModel choice creates only the chosen profile");
      assert.equal(stored.profiles["Multi Gateway"]?.model, "multi-gw/beta");
      assert.equal(stored.profiles["Multi Gateway"]?.providerName, "multi-gw");
      const catalogIds = stored.customProviders?.["multi-gw"]?.models.map((m) => m.id);
      assert.deepEqual(catalogIds, ["alpha", "beta", "gamma"], "all discovered models remain in provider catalog");
      assert.equal(stored.customProviders?.["multi-gw"]?.models.find((m) => m.id === "alpha")?.contextWindow, 32000);
      assert.equal(stored.customProviders?.["multi-gw"]?.models.find((m) => m.id === "beta")?.maxTokens, 8192);
      assert.equal(controls.hook().customModelSetup, undefined);
    } finally {
      controls.close();
    }
  });

  it("supports 'all', numeric index, and bare/qualified ids on targetModel", () => {
    const base: CustomModelSetupState = {
      ...INITIAL_CUSTOM_MODEL_SETUP,
      field: "targetModel",
      provider: "team",
      discoveredModels: ["m1", "m2", "m3"],
      choiceIndex: 1,
    };
    assert.deepEqual(parseTargetModelChoice(base, ""), { selectedModelIds: ["m2"] });
    assert.deepEqual(parseTargetModelChoice(base, "3"), { selectedModelIds: ["m3"] });
    assert.deepEqual(parseTargetModelChoice(base, "team/m1"), { selectedModelIds: ["m1"] });
    assert.deepEqual(parseTargetModelChoice(base, "ALL"), { selectedModelIds: ["m1", "m2", "m3"] });
    assert.ok("error" in parseTargetModelChoice(base, "99"));
    assert.ok("error" in parseTargetModelChoice(base, "unknown"));
  });

  it("creates profiles for all discovered models when targetModel is 'all' and activates the first", async () => {
    await useTempStore();
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ id: "a" }, { id: "b" }],
    }), { status: 200 })) as typeof fetch;

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["all-gw", "https://all.example/v1", "secret", "openai", "", "no", "", ""]) {
        await controls.hook().submitCustomModel(value);
      }
      await waitForCondition(() => controls.hook().customModelSetup?.field === "targetModel");
      await controls.hook().submitCustomModel("all");
      await waitForCondition(() => controls.saved.length === 1);
      const stored = await loadProfileStore();
      assert.equal(stored.activeProfile, "all-gw-a");
      assert.equal(stored.profiles["all-gw-a"]?.model, "all-gw/a");
      assert.equal(stored.profiles["all-gw-b"]?.model, "all-gw/b");
      assert.equal(Object.keys(stored.profiles).length, 2);
    } finally {
      controls.close();
    }
  });

  it("keeps single-model discovery behavior (display name as profile, immediate onSaved, no targetModel)", async () => {
    await useTempStore();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ data: [{ id: "reasoner", context_length: 131072 }] }), { status: 200 });
    }) as typeof fetch;

    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["team", "https://gateway.example/v1", "test-key", "openai", "", "no", "", "Team Gateway"]) {
        await controls.hook().submitCustomModel(value);
      }
      await waitForCondition(() => controls.saved.length === 1);
      assert.deepEqual(controls.saved, ["Team Gateway"]);
      assert.equal(fetchCount, 1);
      const stored = await loadProfileStore();
      assert.equal(stored.activeProfile, "Team Gateway");
      assert.deepEqual(Object.keys(stored.profiles), ["Team Gateway"]);
      assert.equal(stored.profiles["Team Gateway"]?.model, "team/reasoner");
      assert.equal(stored.profiles["Team Gateway"]?.providerName, "team");
    } finally {
      controls.close();
    }
  });

  it("does not overwrite an unrelated profile occupying displayName", async () => {
    await useTempStore();
    await saveProfile("Team Gateway", {
      model: "other/model",
      baseUrl: "https://other.example/v1",
      apiKey: "other-key",
    }, false);

    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "solo" }] }), { status: 200 })) as typeof fetch;
    const controls = mountWizard();
    try {
      controls.hook().startAddCustomModel();
      for (const value of ["team", "https://gateway.example/v1", "key", "openai", "", "no", "", "Team Gateway"]) {
        await controls.hook().submitCustomModel(value);
      }
      await waitForCondition(() => controls.saved.length === 1);
      assert.notEqual(controls.saved[0], "Team Gateway");
      const store = await loadProfileStore();
      assert.equal(store.profiles["Team Gateway"]?.model, "other/model");
      assert.equal(store.profiles[controls.saved[0]!]?.model, "team/solo");
      assert.equal(store.activeProfile, controls.saved[0]);
    } finally {
      controls.close();
    }
  });

  it("reuses cached model definitions without re-fetching or early disk writes", async () => {
    const configPath = await useTempStore();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ data: [{ id: "x1" }, { id: "x2" }] }), { status: 200 });
    }) as typeof fetch;
    const result = await discoverCustomProviderModelDefs({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "cache-gw",
      baseUrl: "https://cache.example/v1",
      apiKey: "k",
    });
    assert.equal(calls, 1);
    assert.deepEqual(result.models, ["x1", "x2"]);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).customProviders, undefined);

    await saveDiscoveredCustomProvider({
      ...INITIAL_CUSTOM_MODEL_SETUP,
      provider: "cache-gw",
      baseUrl: "https://cache.example/v1",
      apiKey: "k",
      discoveredModels: result.models,
      discoveredModelDefs: result.modelDefs,
    }, { selectedModelIds: ["x2"] });
    assert.equal(calls, 1);
  });

  it("keeps wizard prompts consistent across promptPlaceholder and overlay lines", () => {
    for (const field of [
      "provider", "baseUrl", "apiKey", "protocol", "modelId", "reasoning",
      "thinkingLevel", "capabilities", "thinkingFormat", "reasoningEffortSupport",
      "displayName", "targetModel",
    ] as const) {
      assert.equal(
        promptPlaceholder({ acMode: "custom-model-setup", modelSetupField: field }),
        customModelPromptPlaceholder(field),
      );
    }
    assert.equal(customModelPromptPlaceholder("capabilities"), "Context window, max tokens, image input? (Enter keeps defaults)");
    assert.match(customModelTextHint({ ...INITIAL_CUSTOM_MODEL_SETUP, field: "apiKey" }), /type 'none'/);
    assert.equal(customModelTextHint({ ...INITIAL_CUSTOM_MODEL_SETUP, field: "capabilities" }), "Enter keeps defaults  ·  e.g. 262144,32768 or image  ·  Esc cancel");

    const displaySetup: CustomModelSetupState = {
      ...INITIAL_CUSTOM_MODEL_SETUP,
      field: "displayName",
      provider: "team",
      baseUrl: "https://gateway.example/v1",
      apiKey: "secret",
    };
    const texts = customModelSummaryLines(displaySetup).map((line) => line.text);
    assert.ok(texts.length <= 6, texts.join("\n"));
    assert.ok(texts.some((text) => text.startsWith("Display name: editing")));
  });
});
