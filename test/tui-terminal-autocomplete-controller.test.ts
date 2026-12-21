import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { describe, it } from "node:test";
import { saveProfile, removeProfile } from "../src/profile-store.ts";
import type { ModelRef } from "../src/models.ts";
import { TerminalAutocompleteController } from "../src/tui/terminal-autocomplete-controller.ts";

describe("terminal autocomplete controller", () => {
  it("navigates and accepts command candidates through one input value", () => {
    let value = "/";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });

    controller.update();
    assert.equal(controller.getState().mode, "command");
    assert.ok(controller.getState().commands.length > 0);
    controller.handleKey({ downArrow: true });
    assert.equal(controller.getState().index, 1);
    controller.handleKey({ tab: true });
    assert.ok(value.startsWith("/"));
    assert.equal(controller.getState().mode, null);
  });

  it("invalidates stale file scans when input changes", async () => {
    let value = "src/tui/term";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });

    controller.update();
    value = "/";
    controller.update();
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(controller.getState().mode, "command");
    assert.equal(controller.getState().fileFragment, "");
  });

  it("opens the model picker with a bare query so the prompt shows its placeholder", () => {
    let value = "/model";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });

    // Ink's openModelPicker puts the query itself in the prompt; keeping
    // `/model ` there hid the `Search models` placeholder and made the two
    // clients type different text into the same field.
    controller.openModelPicker();
    assert.equal(value, "");
    assert.equal(controller.getState().mode, "model-picker");
    assert.equal(controller.getState().modelQuery, "");
    assert.ok(controller.getState().models.length > 0);

    value = "gpt-4o-mini";
    controller.update();
    assert.equal(controller.getState().mode, "model-picker");
    assert.equal(controller.getState().modelQuery, "gpt-4o-mini");

    controller.openModelPicker("anthropic");
    assert.equal(value, "anthropic");
    assert.equal(controller.getState().modelQuery, "anthropic");
  });

  it("offers Add custom model as the first catalog row", () => {
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => "",
      setInput: () => {},
    });
    controller.openModelPicker();
    assert.equal(controller.getState().models[0], "add-custom-model");
  });

  it("moves through API protocol choices in All models setup", () => {
    const model: ModelRef = {
      provider: "openai",
      id: "gpt-4o",
      name: "GPT-4o",
      api: "openai-completions",
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: ["OPENAI_API_KEY"],
      capabilities: { input: ["text"], tools: true },
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: false,
    };
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => "",
      setInput: () => {},
    });
    controller.openModelSetup({ model, baseUrl: model.baseUrl, apiKey: "", field: "protocol", protocolIndex: 0 });

    assert.equal(controller.handleKey({ downArrow: true }), true);
    assert.equal(controller.getState().modelSetup?.protocolIndex, 1);
    assert.equal(controller.handleKey({ downArrow: true }), true);
    assert.equal(controller.getState().modelSetup?.protocolIndex, 2);
  });

  it("keeps model setup as a sticky overlay and advances to the API key field", () => {
    let value = "";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });
    const model = {
      id: "test-model",
      name: "Test",
      provider: "test",
      api: "openai-completions" as const,
      protocol: "openai-compatible" as const,
      baseUrl: "https://example.test/v1",
      apiKeyEnv: [],
      capabilities: { input: ["text" as const], tools: true },
      contextWindow: 4096,
      maxTokens: 256,
      reasoning: false,
    };
    controller.openModelSetup({ model, baseUrl: model.baseUrl, apiKey: "", field: "baseUrl" });
    assert.equal(controller.getState().mode, "model-setup");
    controller.update("/ignored");
    assert.equal(controller.getState().mode, "model-setup");
    controller.setModelSetup({ model, baseUrl: model.baseUrl, apiKey: "", field: "apiKey" });
    assert.equal(controller.getState().modelSetup?.field, "apiKey");
  });

  it("moves the profile-list selection independently of the shared index", () => {
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => "",
      setInput: () => {},
    });
    controller.openProfileList({
      selectedIndex: 0,
      profiles: [
        { name: "one", active: false, model: "a/b", baseUrl: "https://a" },
        { name: "two", active: false, model: "c/d", baseUrl: "https://c" },
      ],
    });
    controller.handleKey({ downArrow: true });
    assert.equal(controller.getState().profileListState?.selectedIndex, 1);
    assert.equal(controller.getState().index, 0);
  });

  it("completes finite slash-command arguments", () => {
    let value = "/tasks ";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });

    controller.update();
    assert.equal(controller.getState().mode, "command");
    assert.deepEqual(controller.getState().argumentCandidates, ["show", "hide", "compact", "expanded", "clear"]);
    controller.handleKey({ downArrow: true });
    controller.handleKey({ tab: true });
    assert.equal(value, "/tasks hide");
    assert.equal(controller.getState().mode, null);
  });

  it("loads session IDs for /resume completion and ignores stale results", async () => {
    let value = "/resume a";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
      listSessionIds: async () => ["abc123", "def456"],
    });

    controller.update();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(controller.getState().mode, "command");
    assert.deepEqual(controller.getState().argumentCandidates, ["abc123"]);
    controller.handleKey({ tab: true });
    assert.equal(value, "/resume abc123");
  });

  it("loads visible session metadata for a bare /resume picker", async () => {
    let value = "/resume";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
      listSessions: async () => [
        { id: "abc123", createdAt: 1, lastActiveAt: 3, messageCount: 4, preview: "first prompt" },
        { id: "def456", createdAt: 1, lastActiveAt: 2, messageCount: 2, preview: "second prompt" },
      ],
    });

    controller.update();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(controller.getState().mode, "session-list");
    assert.deepEqual(controller.getState().sessions.map((session) => session.id), ["abc123", "def456"]);
    controller.handleKey({ downArrow: true });
    controller.handleKey({ tab: true });
    assert.equal(value, "/resume def456");
    assert.equal(controller.getState().mode, null);
  });

  it("filters command candidates while the session command is still being typed", () => {
    let value = "/s";
    const controller = new TerminalAutocompleteController({
      cwd: process.cwd(),
      getInput: () => value,
      setInput: (next) => { value = next; },
    });

    controller.update();
    assert.deepEqual(
      controller.getState().commands.map((command) => command.name),
      ["sessions", "specdev", "specdev-model", "search", "skill", "skills"],
    );
    value = "/sess";
    controller.update();
    assert.deepEqual(controller.getState().commands.map((command) => command.name), ["sessions"]);
  });

  it("deletes the highlighted configured model on Ctrl+D and refreshes in place", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-cfg-delete-"));
    const originalStorePath = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(dir, "models.json");
    try {
      await saveProfile("test-cfg-a", { model: "openai/gpt-4o-mini", baseUrl: "https://a", apiKey: "sk-a" });
      await saveProfile("test-cfg-b", { model: "anthropic/claude-sonnet-4", baseUrl: "https://b", apiKey: "sk-b" });

      const controller = new TerminalAutocompleteController({
        cwd: process.cwd(),
        getInput: () => "",
        setInput: () => {},
        onModelPickerDeleteConfigured: async (name) => {
          await removeProfile(name);
          return true;
        },
      });

      controller.openModelPicker();
      // Wait for the configured list to finish loading from disk.
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (controller.getState().configuredModels.length > 0 || Date.now() - start > 1000) resolve(undefined);
          else setTimeout(check, 10);
        };
        check();
      });
      assert.ok(controller.getState().configuredModels.length >= 2);

      // Switch to the Configured models section.
      controller.handleKey({ leftArrow: true });
      assert.equal(controller.getState().modelPickerSection, "configured");
      const before = controller.getState().configuredModels.map((profile) => profile.name);
      const highlight = controller.getState().configuredModels[0].name;

      // Ctrl+D (delivered as the EOT control char) removes the highlighted row.
      controller.handleKey({ ctrl: true, ch: "\u0004" });
      await new Promise((resolve) => {
        const start = Date.now();
        const check = () => {
          if (controller.getState().configuredModels.length === before.length - 1 || Date.now() - start > 1000) resolve(undefined);
          else setTimeout(check, 10);
        };
        check();
      });

      const after = controller.getState().configuredModels.map((profile) => profile.name);
      assert.equal(after.length, before.length - 1);
      assert.ok(!after.includes(highlight));
      assert.equal(controller.getState().modelPickerSection, "configured");
    } finally {
      if (originalStorePath === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = originalStorePath;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
