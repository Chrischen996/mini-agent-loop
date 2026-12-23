import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeLlmConfig } from "../src/llm/config.ts";
import type { ModelProfileStore } from "../src/profile-store.ts";
import { SessionManager } from "../src/session-manager.ts";
import { handleRoleModelCommand } from "../src/tui/session/plan-model-commands.ts";

describe("TUI role model commands", () => {
  it("drops a profile result when /clear changed the session during the read", async () => {
    const manager = new SessionManager({ sessionId: "session-before-clear" });
    let finishRead!: () => void;
    const readGate = new Promise<void>((resolve) => { finishRead = resolve; });
    const roleConfigs = { current: {} };
    const llm = makeLlmConfig({ apiKey: "test-key", baseUrl: "https://example.test/v1", model: "test-model" });
    const notices: string[] = [];
    let persisted = 0;
    const store: ModelProfileStore = {
      version: 1,
      activeProfile: null,
      profiles: {
        researcher: {
          model: "openai/gpt-4o-mini",
          baseUrl: "https://role.example/v1",
          apiKey: "role-test-key",
        },
      },
    };

    const command = handleRoleModelCommand({
      getSessionManager: () => manager,
      setInput: () => undefined,
      llmRef: { current: llm },
      localRoleLlmConfigsRef: roleConfigs,
      historyRef: { current: [] },
      persistSessionSnapshot: async () => { persisted += 1; },
      dispatch: (action) => {
        if (action.type === "ADD_NOTICE") notices.push(action.text);
      },
    }, "researcher", "researcher", async () => {
        await readGate;
        return store;
    });

    manager.setSessionId("session-after-clear");
    finishRead();

    await command;
    assert.deepEqual(roleConfigs.current, {});
    assert.equal(persisted, 0);
    assert.deepEqual(notices, []);
  });
});
