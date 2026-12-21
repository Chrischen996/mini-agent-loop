import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Dispatch, MutableRefObject } from "react";
import { handleProfileSubmit, type ProfileSubmitDeps } from "../src/tui/session/profile-submit.ts";
import type { LlmConfig } from "../src/llm/index.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { AcMode } from "../src/tui/input-utils.ts";
import type { ModelSetupState, PendingProfileSetup, ProfileListState } from "../src/tui/types.ts";

type Harness = {
  deps: ProfileSubmitDeps;
  input: () => string;
  acMode: () => AcMode;
  setup: () => ModelSetupState | undefined;
  pendingProfile: () => PendingProfileSetup | null;
  modelName: () => string;
};

function llm(model = "claude-sonnet-4"): LlmConfig {
  return {
    provider: "anthropic",
    model,
    capabilities: { toolUse: true, streaming: true, reasoning: false },
  } as unknown as LlmConfig;
}

function makeHarness(overrides: {
  acMode?: AcMode;
  setup?: ModelSetupState;
  pendingProfileSetup?: PendingProfileSetup | null;
  profileListState?: ProfileListState | null;
} = {}): Harness {
  let input = "";
  let mode: AcMode = overrides.acMode ?? null;
  let setup = overrides.setup;
  let pendingProfile = overrides.pendingProfileSetup ?? null;
  let currentLlm = llm();

  const acModeRef = { current: mode } as MutableRefObject<AcMode>;
  const modelSetupRef = { current: setup } as MutableRefObject<ModelSetupState | undefined>;
  const llmRef = { current: currentLlm } as MutableRefObject<LlmConfig>;
  const historyRef = { current: [] } as unknown as MutableRefObject<never[]>;

  const deps: ProfileSubmitDeps = {
    trimmed: "",
    acMode: mode,
    acModeRef,
    modelSetupRef,
    pendingProfileSetup: pendingProfile,
    profileListState: overrides.profileListState ?? null,
    llm: currentLlm,
    llmRef,
    historyRef,
    dispatch: (() => {}) as Dispatch<TuiAction>,
    setLlm: (next) => { currentLlm = next; },
    setInput: (value) => { input = value; },
    setAcMode: (next) => { mode = next; acModeRef.current = next; },
    setModelSetup: (next) => { setup = next; modelSetupRef.current = next; },
    setPendingProfileSetup: (next) => { pendingProfile = next; },
    clearAc: () => { mode = null; acModeRef.current = null; },
    persistSessionSnapshot: async () => {},
  };
  return {
    deps,
    input: () => input,
    acMode: () => mode,
    setup: () => setup,
    pendingProfile: () => pendingProfile,
    modelName: () => currentLlm.model,
  };
}

describe("handleProfileSubmit", () => {
  it("is a no-op outside a form step", async () => {
    const h = makeHarness();
    const outcome = await handleProfileSubmit({ ...h.deps, trimmed: "hello" });
    assert.deepEqual(outcome, { handled: false });
  });

  it("saves the profile name and closes the prompt step", async () => {
    const h = makeHarness({
      acMode: "profile-name",
      pendingProfileSetup: {
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-test",
      } as PendingProfileSetup,
    });
    const outcome = await handleProfileSubmit({ ...h.deps, trimmed: "" });
    assert.deepEqual(outcome, { handled: true });
    assert.equal(h.input(), "");
    assert.equal(h.acMode(), null);
    assert.equal(h.pendingProfile(), null);
  });

  it("activates the highlighted saved profile", async () => {
    const h = makeHarness({
      acMode: "profile-list",
      profileListState: {
        profiles: [{ name: "work" }, { name: "home" }],
        selectedIndex: 1,
      } as unknown as ProfileListState,
    });
    const outcome = await handleProfileSubmit({ ...h.deps, trimmed: "" });
    assert.deepEqual(outcome, { handled: true });
    assert.equal(h.input(), "");
    assert.equal(h.acMode(), null);
  });

  it("walks Base URL → API key → protocol → effort inside /model setup", async () => {
    const base = {
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      apiKey: "sk-test",
      field: "baseUrl",
      onComplete: { kind: "specdev-coder" },
    } as unknown as ModelSetupState;

    const urlStep = makeHarness({ acMode: "model-setup", setup: base });
    assert.deepEqual(await handleProfileSubmit({ ...urlStep.deps, trimmed: "https://api.anthropic.com/" }), { handled: true });
    assert.equal(urlStep.setup()?.field, "apiKey");
    assert.equal(urlStep.setup()?.baseUrl, "https://api.anthropic.com");
    assert.equal(urlStep.input(), "sk-test");
    assert.deepEqual(urlStep.setup()?.onComplete, { kind: "specdev-coder" });

    const keyStep = makeHarness({ acMode: "model-setup", setup: { ...base, field: "apiKey" } });
    assert.deepEqual(await handleProfileSubmit({ ...keyStep.deps, trimmed: "sk-live" }), { handled: true });
    assert.equal(keyStep.setup()?.field, "protocol");
    assert.equal(keyStep.setup()?.apiKey, "sk-live");
    assert.deepEqual(keyStep.setup()?.onComplete, { kind: "specdev-coder" });
    assert.equal(keyStep.acMode(), "model-setup");

    assert.deepEqual(await handleProfileSubmit({ ...keyStep.deps, trimmed: "responses" }), { handled: true });
    assert.equal(keyStep.setup()?.protocol, "openai-responses");
    assert.equal(keyStep.setup()?.field, "effort");
    assert.equal(keyStep.acMode(), "effort-picker");
  });

  it("accepts the highlighted API protocol when the protocol step is submitted empty", async () => {
    const setup = {
      model: { provider: "openai", id: "gpt-4o" },
      apiKey: "sk-test",
      field: "protocol",
      protocolIndex: 3,
    } as unknown as ModelSetupState;
    const h = makeHarness({ acMode: "model-setup", setup });
    assert.deepEqual(await handleProfileSubmit({ ...h.deps, trimmed: "" }), { handled: true });
    assert.equal(h.setup()?.protocol, "anthropic-messages");
    assert.equal(h.setup()?.field, "effort");
    assert.equal(h.acMode(), "effort-picker");
  });

  it("asks for delete confirmation before removing a profile", async () => {
    const setup = {
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      apiKey: "sk-test",
      field: "apiKey",
      resumeField: "apiKey",
    } as unknown as ModelSetupState;
    const h = makeHarness({ acMode: "model-setup", setup });
    assert.deepEqual(await handleProfileSubmit({ ...h.deps, trimmed: "delete" }), { handled: true });
    assert.equal(h.setup()?.field, "deleteConfirm");
    assert.equal(h.setup()?.resumeField, "apiKey");
  });
});
