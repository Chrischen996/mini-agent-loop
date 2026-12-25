/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import React, { useRef } from "react";
import { Text } from "ink";
import {
  saveCustomProvider,
  saveProfile,
} from "../src/profile-store.ts";
import {
  PROVIDER_DELETE_CONFIRM_MS,
  countProfilesForCustomProvider,
  customProviderForConfiguredProfile,
  customProviderProfilesCountSync,
  loadCustomProviderProfilesCount,
  providerDeleteConfirmNotice,
} from "../src/tui/model-picker.ts";
import { useAutocomplete } from "../src/tui/hooks/useAutocomplete.ts";
import { createInputStore } from "../src/tui/input-store.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { AutocompleteNavKey } from "../src/tui/autocomplete.ts";

const { render } = await import("ink-testing-library");

const CTRL_D: AutocompleteNavKey = { ctrl: true, ch: "\u0004" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!condition() && Date.now() - start < timeoutMs) {
    await sleep(15);
  }
  assert.ok(condition(), "condition was not met before timeout");
}

type HarnessControls = {
  press: (key: AutocompleteNavKey) => boolean;
  state: () => {
    acMode: string | null;
    acIndex: number;
    modelPickerSection: string;
    configuredNames: string[];
  };
};

type MountPickerOptions = {
  onDeleteConfigured?: (name: string) => Promise<boolean>;
  onDeleteProvider?: (provider: string, fallbackProfileName: string) => Promise<boolean>;
  dispatchNotice?: (action: Extract<TuiAction, { type: "ADD_NOTICE" }>) => void;
  dispatch?: (action: TuiAction) => void;
};

function mountPicker(options: MountPickerOptions) {
  const controls: HarnessControls & { openPicker: () => void } = {
    press: () => false,
    openPicker: () => {},
    state: () => ({ acMode: null, acIndex: 0, modelPickerSection: "catalog", configuredNames: [] }),
  };
  function Harness() {
    const store = useRef(createInputStore("")).current;
    const ac = useAutocomplete({
      inputStore: store,
      cwd: process.cwd(),
      setInput: (value) => store.set(value),
      resetInputCursorToEnd: () => {},
      onModelPickerDeleteConfigured: options.onDeleteConfigured,
      onModelPickerDeleteCustomProvider: options.onDeleteProvider,
      ...(options.dispatchNotice ? { dispatchNotice: options.dispatchNotice } : {}),
      ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    });
    controls.press = (key) => ac.handleAutocompleteKey(key);
    controls.openPicker = () => ac.openModelPicker("", undefined, "configured");
    controls.state = () => ({
      acMode: ac.acMode,
      acIndex: ac.acIndex,
      modelPickerSection: ac.modelPickerSection,
      configuredNames: ac.configuredModelCandidates.map((profile) => profile.name),
    });
    return React.createElement(Text, null, `${ac.acMode ?? "closed"}|${ac.modelPickerSection}|${ac.acIndex}`);
  }
  const view = render(React.createElement(Harness));
  return { controls, cleanup: () => view.cleanup() };
}

describe("model-picker custom provider helpers", () => {
  const originalStorePath = process.env.MINI_AGENT_MODEL_CONFIG;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (originalStorePath === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
    else process.env.MINI_AGENT_MODEL_CONFIG = originalStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("extracts a trimmed custom provider id and counts linked profiles", () => {
    assert.equal(customProviderForConfiguredProfile(undefined), undefined);
    assert.equal(customProviderForConfiguredProfile({}), undefined);
    assert.equal(customProviderForConfiguredProfile({ providerName: "   " }), undefined);
    assert.equal(customProviderForConfiguredProfile({ providerName: " acme " }), "acme");
    assert.equal(
      countProfilesForCustomProvider(
        [{ providerName: "acme" }, { providerName: " acme " }, { providerName: "other" }, {}],
        "acme",
      ),
      2,
    );
  });

  it("loads provider profile counts from the persisted store and formats the notice", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-provider-count-"));
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(tempDir, "models.json");
    await saveCustomProvider("acme-gw", {
      baseUrl: "https://acme.example/v1",
      protocol: "openai-completions",
      apiKey: "sk-acme",
      models: [{ id: "m1" }, { id: "m2" }],
    });
    await saveProfile("acme-m1", {
      model: "m1",
      baseUrl: "https://acme.example/v1",
      apiKey: "sk-acme",
      providerName: "acme-gw",
    }, false);
    await saveProfile("acme-m2", {
      model: "m2",
      baseUrl: "https://acme.example/v1",
      apiKey: "sk-acme",
      providerName: "acme-gw",
    }, false);
    await saveProfile("plain-profile", {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-plain",
    }, false);

    assert.equal(await loadCustomProviderProfilesCount("acme-gw"), 2);
    assert.equal(await loadCustomProviderProfilesCount("missing-provider"), 0);
    assert.equal(customProviderProfilesCountSync("acme-gw"), 2);

    const notice = providerDeleteConfirmNotice("acme-gw", 2);
    assert.equal(notice.title, "Delete custom provider?");
    assert.match(notice.text, /provider "acme-gw"/);
    assert.match(notice.text, /all 2 of its profiles/);
    assert.match(notice.text, /within 5s/);
    assert.ok(PROVIDER_DELETE_CONFIRM_MS >= 1000);
  });
});

describe("useAutocomplete custom provider deletion confirmation", () => {
  const originalStorePath = process.env.MINI_AGENT_MODEL_CONFIG;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (originalStorePath === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
    else process.env.MINI_AGENT_MODEL_CONFIG = originalStorePath;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  async function seedLinkedProfiles(): Promise<void> {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-provider-delete-"));
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(tempDir, "models.json");
    await saveCustomProvider("acme-gw", {
      baseUrl: "https://acme.example/v1",
      protocol: "openai-completions",
      apiKey: "sk-acme",
      models: [{ id: "m1" }, { id: "m2" }],
    });
    await saveProfile("linked-a", {
      model: "m1",
      baseUrl: "https://acme.example/v1",
      apiKey: "sk-acme",
      providerName: "acme-gw",
    }, false);
    await saveProfile("linked-b", {
      model: "m2",
      baseUrl: "https://acme.example/v1",
      apiKey: "sk-acme",
      providerName: "acme-gw",
    }, false);
    await saveProfile("plain-a", {
      model: "openai/gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-plain",
    }, true);
  }

  it("deletes ordinary profiles immediately with a single Ctrl+D", async () => {
    await seedLinkedProfiles();
    const deletedNames: string[] = [];
    const providerCalls: Array<[string, string]> = [];
    const notices: Array<Extract<TuiAction, { type: "ADD_NOTICE" }>> = [];
    const { controls, cleanup } = mountPicker({
      onDeleteConfigured: async (name) => {
        deletedNames.push(name);
        return true;
      },
      onDeleteProvider: async (provider, fallbackProfileName) => {
        providerCalls.push([provider, fallbackProfileName]);
        return true;
      },
      dispatchNotice: (action) => notices.push(action),
    });
    try {
      controls.openPicker();
      await waitFor(() => controls.state().configuredNames.length === 3);
      assert.deepEqual(controls.state().configuredNames, ["plain-a", "linked-a", "linked-b"]);

      controls.press(CTRL_D);
      await waitFor(() => deletedNames.length === 1);
      assert.deepEqual(deletedNames, ["plain-a"]);
      assert.deepEqual(providerCalls, []);
      assert.equal(notices.length, 0);
    } finally {
      cleanup();
    }
  });

  it("requires a second Ctrl+D within 5s to delete a custom provider and falls back cleanly", async () => {
    await seedLinkedProfiles();
    const deletedNames: string[] = [];
    const providerCalls: Array<[string, string]> = [];
    const notices: Array<Extract<TuiAction, { type: "ADD_NOTICE" }>> = [];
    const { controls, cleanup } = mountPicker({
      onDeleteConfigured: async (name) => {
        deletedNames.push(name);
        return true;
      },
      onDeleteProvider: async (provider, fallbackProfileName) => {
        providerCalls.push([provider, fallbackProfileName]);
        return true;
      },
      dispatchNotice: (action) => notices.push(action),
    });
    try {
      controls.openPicker();
      await waitFor(() => controls.state().configuredNames.length === 3);
      controls.press({ downArrow: true });
      await sleep(20);
      assert.equal(controls.state().acIndex, 1);

      assert.equal(controls.press(CTRL_D), true);
      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.title, "Delete custom provider?");
      assert.match(notices[0]?.text ?? "", /all 2 of its profiles/);
      assert.deepEqual(providerCalls, []);
      assert.deepEqual(deletedNames, []);

      assert.equal(controls.press(CTRL_D), true);
      await waitFor(() => providerCalls.length === 1);
      assert.deepEqual(providerCalls, [["acme-gw", "linked-a"]]);
      assert.deepEqual(deletedNames, []);

      // Third Ctrl+D starts a fresh confirmation rather than repeating delete.
      controls.press(CTRL_D);
      assert.equal(notices.length, 2);
      assert.equal(providerCalls.length, 1);
    } finally {
      cleanup();
    }
  });

  it("falls back to onModelPickerDeleteConfigured when provider callback is omitted and uses dispatch", async () => {
    await seedLinkedProfiles();
    const deletedNames: string[] = [];
    const actions: TuiAction[] = [];
    const { controls, cleanup } = mountPicker({
      onDeleteConfigured: async (name) => {
        deletedNames.push(name);
        return true;
      },
      dispatch: (action) => actions.push(action),
    });
    try {
      controls.openPicker();
      await waitFor(() => controls.state().configuredNames.length === 3);
      controls.press({ downArrow: true });
      await sleep(20);

      controls.press(CTRL_D);
      assert.equal(actions.length, 1);
      assert.equal(actions[0]?.type, "ADD_NOTICE");
      assert.deepEqual(deletedNames, []);

      controls.press(CTRL_D);
      await waitFor(() => deletedNames.length === 1);
      assert.deepEqual(deletedNames, ["linked-a"]);
    } finally {
      cleanup();
    }
  });

  it("cancels a pending provider confirmation on timeout, selection move, section switch, and Esc", async () => {
    await seedLinkedProfiles();
    const providerCalls: string[] = [];
    const notices: unknown[] = [];
    const { controls, cleanup } = mountPicker({
      onDeleteProvider: async (provider) => {
        providerCalls.push(provider);
        return true;
      },
      dispatchNotice: (action) => notices.push(action),
    });
    try {
      controls.openPicker();
      await waitFor(() => controls.state().configuredNames.length === 3);
      controls.press({ downArrow: true });
      await sleep(20);

      // Moving selection invalidates the pending confirmation.
      controls.press(CTRL_D);
      controls.press({ downArrow: true });
      await sleep(20);
      assert.equal(controls.state().acIndex, 2);
      controls.press(CTRL_D);
      assert.equal(providerCalls.length, 0, "new row must only arm confirmation");
      assert.equal(notices.length, 2);

      // Escape closes the picker and clears the pending state.
      controls.press({ escape: true });
      await sleep(20);
      assert.equal(controls.state().acMode, null);
      controls.openPicker();
      await waitFor(() => controls.state().configuredNames.length === 3);
      controls.press({ downArrow: true });
      await sleep(20);
      assert.equal(controls.state().configuredNames[controls.state().acIndex], "linked-a");
      controls.press(CTRL_D);
      assert.equal(providerCalls.length, 0, "reopening picker must not confirm old pending");
      assert.equal(notices.length, 3);

      // Switching section clears pending confirmation.
      controls.press({ rightArrow: true });
      await sleep(20);
      assert.equal(controls.state().modelPickerSection, "catalog");
      controls.press(CTRL_D);
      assert.equal(providerCalls.length, 0, "Ctrl+D on catalog is a no-op");

      // Timeout expires the armed confirmation.
      controls.press({ leftArrow: true });
      await sleep(20);
      controls.press({ downArrow: true });
      await sleep(20);
      assert.equal(controls.state().configuredNames[controls.state().acIndex], "linked-a");
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        controls.press(CTRL_D);
        assert.equal(notices.length, 4);
        mock.timers.tick(PROVIDER_DELETE_CONFIRM_MS + 100);
        controls.press(CTRL_D);
        assert.equal(providerCalls.length, 0, "Ctrl+D after 5s must re-arm instead of deleting");
        assert.equal(notices.length, 5);
      } finally {
        mock.timers.reset();
      }
    } finally {
      cleanup();
    }
  });
});
