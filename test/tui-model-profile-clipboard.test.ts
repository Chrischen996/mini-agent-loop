import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeClipboardText } from "../src/tui/clipboard.ts";
import type { TuiAction } from "../src/tui/state.ts";
import {
  deleteConfiguredProfile,
  type DeleteProfileDeps,
  type DeleteProfileState,
} from "../src/tui/features/model-profile/index.ts";
import type { LlmConfig } from "../src/llm/index.ts";
import type { AgentMessage } from "../src/types.ts";

function llm(model: string, capabilities: string[] = ["text"], provider?: string): LlmConfig {
  // MODEL_CHANGED carries a qualified `provider/id` reference, so the fake
  // config keeps the two halves of the reference in separate fields. When no
  // provider is passed explicitly, the `provider/id` shape of `model` seeds it.
  const resolvedProvider = provider ?? (model.includes("/") ? model.slice(0, model.indexOf("/")) : "provider");
  return { model, provider: resolvedProvider, capabilities } as unknown as LlmConfig;
}

function harness(options: {
  activeProfile?: string;
  removeError?: Error;
  history?: AgentMessage[];
  nextLlm?: LlmConfig;
}) {
  const actions: TuiAction[] = [];
  const persisted: { messages: AgentMessage[]; model: string }[] = [];
  const removed: string[] = [];
  const adapted: string[] = [];
  const state: DeleteProfileState = {
    llmRef: { current: llm("model", ["text"], "old") },
    historyRef: { current: options.history ?? [] },
    setLlm: () => undefined,
    dispatch: (action: TuiAction) => actions.push(action),
    persistSession: async (messages, config) => {
      persisted.push({ messages, model: config.model });
    },
  };
  const deps: DeleteProfileDeps = {
    activeProfile: () => options.activeProfile,
    remove: async (name) => {
      removed.push(name);
      if (options.removeError) throw options.removeError;
    },
    reloadLlm: () => options.nextLlm ?? llm("model", ["text", "vision"], "next"),
    adaptHistory: (messages) => {
      adapted.push(`${messages.length}`);
      return messages;
    },
  };
  return { state, deps, actions, persisted, removed, adapted };
}

describe("deleteConfiguredProfile", () => {
  it("removes a non-active profile without touching the live model", async () => {
    const h = harness({ activeProfile: "other" });

    const ok = await deleteConfiguredProfile("old", h.state, h.deps);

    assert.equal(ok, true);
    assert.deepEqual(h.removed, ["old"]);
    assert.equal(h.state.llmRef.current.model, "model", "the live model must not change");
    assert.equal(h.state.llmRef.current.provider, "old", "the live provider must not change");
    assert.equal(h.persisted.length, 0, "a non-active deletion must not persist a snapshot");
    const notice = h.actions[0] as Extract<TuiAction, { type: "ADD_NOTICE" }>;
    assert.equal(notice.title, "Model");
    assert.match(notice.text, /deleted/);
  });

  it("switches the live model when the active profile is deleted", async () => {
    const h = harness({
      activeProfile: "old",
      history: [
        { role: "user", content: "hi" } as AgentMessage,
        { role: "assistant", content: "yo" } as AgentMessage,
      ],
    });

    const ok = await deleteConfiguredProfile("old", h.state, h.deps);

    assert.equal(ok, true);
    assert.equal(h.state.llmRef.current.model, "model");
    assert.equal(h.state.llmRef.current.provider, "next", "the live provider follows the store");
    assert.equal(h.persisted.length, 1);
    assert.equal(h.persisted[0]?.model, "model");
    assert.deepEqual(h.adapted, ["2"], "multi-turn history must be adapted to the new model");
    const changed = h.actions.find((action) => action.type === "MODEL_CHANGED");
    assert.deepEqual(changed, { type: "MODEL_CHANGED", modelName: "next/model" });
  });

  it("does not adapt a single-message history", async () => {
    const h = harness({
      activeProfile: "old",
      history: [{ role: "user", content: "hi" } as AgentMessage],
    });

    await deleteConfiguredProfile("old", h.state, h.deps);

    assert.deepEqual(h.adapted, []);
    assert.equal(h.persisted.length, 1, "the snapshot is still persisted");
  });

  it("reports a failure and keeps the picker open", async () => {
    const h = harness({ activeProfile: "old", removeError: new Error("store is read-only") });

    const ok = await deleteConfiguredProfile("old", h.state, h.deps);

    assert.equal(ok, false);
    assert.equal(h.state.llmRef.current.model, "model");
    assert.equal(h.persisted.length, 0);
    const notice = h.actions[0] as Extract<TuiAction, { type: "ADD_NOTICE" }>;
    assert.equal(notice.title, "Model profile deletion failed");
    assert.match(notice.text, /read-only/);
  });
});

describe("writeClipboardText", () => {
  it("rejects empty content", async () => {
    const result = await writeClipboardText("", {});
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /no content/i);
  });

  it("uses the first native backend that succeeds on darwin", async () => {
    const commands: string[] = [];
    const result = await writeClipboardText("hello", {
      platform: "darwin",
      env: {},
      run: async (command) => {
        commands.push(command);
      },
      writeStdout: () => undefined,
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, "pbcopy");
    assert.deepEqual(commands, ["pbcopy"]);
  });

  it("falls back to OSC52 when no native backend works", async () => {
    let written = "";
    const result = await writeClipboardText("payload", {
      platform: "linux",
      env: { TERM: "xterm-256color" },
      run: async () => {
        throw new Error("no backend");
      },
      writeStdout: (data) => {
        written += data;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, "osc52");
    assert.match(written, /\x1b\]52;c;/);
  });
});
