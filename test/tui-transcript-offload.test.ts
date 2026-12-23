// Alternate layout: bounded in-memory UI transcript.
//
// The alternate screen owns its scrollback, so every row the user can page
// back to must stay resident. Flow layouts can rely on the terminal's native
// scrollback for sealed history and keep their historical 0 (no cap).
//
// These tests pin the precedence rules and the offload semantics without
// depending on module-load-time env reads.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT,
  createInitialState,
  offloadTranscript,
  parseTranscriptOffloadOverride,
  pruneTranscriptAndDictionaries,
  resolveTranscriptOffloadThreshold,
  tuiReducer,
  type ChatMessage,
} from "../src/tui/state.ts";

const ENV_KEY = "MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD";

function user(text: string): ChatMessage {
  return { kind: "user", text };
}

function assistant(text: string): ChatMessage {
  return { kind: "assistant", text };
}

describe("transcript offload threshold resolution", () => {
  it("uses the conservative cap for alternate when unset", () => {
    assert.equal(
      resolveTranscriptOffloadThreshold("alternate", {}),
      ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT,
    );
  });

  it("keeps the historical 0 for flow layouts when unset", () => {
    assert.equal(resolveTranscriptOffloadThreshold("document", {}), 0);
    assert.equal(resolveTranscriptOffloadThreshold("inline", {}), 0);
  });

  it("treats an explicit 0 as a real override in every layout", () => {
    const env = { [ENV_KEY]: "0" };
    assert.equal(resolveTranscriptOffloadThreshold("alternate", env), 0);
    assert.equal(resolveTranscriptOffloadThreshold("document", env), 0);
    assert.equal(resolveTranscriptOffloadThreshold("inline", env), 0);
  });

  it("lets an explicit positive value win in every layout", () => {
    const env = { [ENV_KEY]: "42" };
    assert.equal(resolveTranscriptOffloadThreshold("alternate", env), 42);
    assert.equal(resolveTranscriptOffloadThreshold("document", env), 42);
    assert.equal(resolveTranscriptOffloadThreshold("inline", env), 42);
  });

  it("ignores malformed overrides instead of disabling the safety net", () => {
    for (const raw of ["", "  ", "-1", "abc", "NaN", "1.5e"]) {
      assert.equal(parseTranscriptOffloadOverride(raw), undefined, `raw=${JSON.stringify(raw)}`);
      assert.equal(
        resolveTranscriptOffloadThreshold("alternate", { [ENV_KEY]: raw }),
        ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT,
        `raw=${JSON.stringify(raw)} must fall back to the layout default`,
      );
    }
  });

  it("truncates fractional values toward zero", () => {
    assert.equal(parseTranscriptOffloadOverride("12.9"), 12);
  });
});

describe("offloadTranscript", () => {
  it("returns the same array reference when under the threshold", () => {
    const messages = [user("a"), assistant("b")];
    assert.equal(offloadTranscript(messages, 10), messages);
  });

  it("returns the same array reference when the threshold is disabled", () => {
    const messages = [user("a"), assistant("b")];
    assert.equal(offloadTranscript(messages, 0), messages);
  });

  it("keeps the first user prompt plus the newest window when over the cap", () => {
    const messages: ChatMessage[] = [];
    for (let index = 0; index < 20; index += 1) {
      messages.push(user(`user-${index}`), assistant(`assistant-${index}`));
    }

    const kept = offloadTranscript(messages, 5);
    assert.equal(kept.length, 6, "origin prompt + 5 newest entries");
    assert.deepEqual(kept[0], user("user-0"));
    assert.deepEqual(kept.slice(1), messages.slice(-5));
  });

  it("does not duplicate the origin when it already sits inside the window", () => {
    // The origin is the newest-but-one entry, so it is already part of the
    // retained tail; the prepend branch must not fire again.
    const messages = [assistant("a"), user("origin"), assistant("b")];
    const kept = offloadTranscript(messages, 2);
    assert.deepEqual(kept, messages.slice(-2));
  });
});

describe("pruneTranscriptAndDictionaries", () => {
  it("drops lookup entries that no longer reference a retained message", () => {
    const oldTool: ChatMessage = {
      kind: "tool_call",
      id: "old-tool",
      name: "read",
      args: "{}",
      rawArgs: {},
      status: "done",
      startedAt: 1,
    };
    const recentTool: ChatMessage = {
      kind: "tool_call",
      id: "recent-tool",
      name: "read",
      args: "{}",
      rawArgs: {},
      status: "done",
      startedAt: 2,
    };

    const state = {
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 3,
      messages: [user("origin"), oldTool, assistant("a"), recentTool, assistant("b")],
    };
    state.toolById = {
      "old-tool": oldTool as Extract<ChatMessage, { kind: "tool_call" }>,
      "recent-tool": recentTool as Extract<ChatMessage, { kind: "tool_call" }>,
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    // origin + newest 3 entries, plus the one-time offload notice appended at
    // the tail (it must not shift any retained index).
    assert.equal(pruned.messages.length, 5, "origin + newest 3 entries + notice");
    assert.equal(pruned.messages.at(-1)?.kind, "notice");
    assert.equal(pruned.messages[0]?.kind, "user");
    assert.ok(pruned.toolById["recent-tool"], "retained tool keeps its lookup");
    assert.equal(pruned.toolById["old-tool"], undefined, "offloaded tool lookup is dropped");
  });

  it("remaps index-based view state onto the trimmed transcript", () => {
    // 20 entries, cap 5: the retained array is [origin, ...last 5], so every
    // kept entry after the origin moves by a non-uniform amount.
    const messages: ChatMessage[] = [user("origin")];
    for (let index = 1; index < 20; index += 1) messages.push(assistant(`entry-${index}`));

    const state = {
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 5,
      messages,
      // Indices 16..19 survive at 2..5; index 3 is dropped.
      expandedThinking: [3, 16, 18],
      focusedMessageIndex: 17,
      toolChange: { id: "tool-16", index: 16, revision: 2 },
      subagentChange: { id: "subagent-18", index: 18, revision: 3 },
    };

    const pruned = pruneTranscriptAndDictionaries(state);

    // The notice is appended after the retained window, so the remapped
    // indices below are unaffected.
    assert.equal(pruned.messages.length, 7, "origin + newest 5 entries + notice");
    assert.equal(pruned.messages.at(-1)?.kind, "notice");
    assert.equal(pruned.messages[0]?.kind, "user");
    // Resolve by content, not by number: the origin prompt stays at 0 while
    // the tail shifts by a different offset.
    const textAt = (index: number): string | undefined => {
      const message = pruned.messages[index];
      return message?.kind === "assistant" ? message.text : undefined;
    };
    assert.equal(textAt(2), "entry-16");
    assert.equal(textAt(3), "entry-17");
    assert.equal(textAt(4), "entry-18");
    assert.deepEqual(pruned.expandedThinking, [2, 4], "dropped index removed, kept ones remapped");
    assert.equal(textAt(pruned.focusedMessageIndex), "entry-17");
    assert.equal(textAt(pruned.toolChange?.index ?? -1), "entry-16");
    assert.equal(textAt(pruned.subagentChange?.index ?? -1), "entry-18");
    assert.equal(pruned.toolChange?.revision, 2, "revision is preserved");
  });

  it("clears focus and change markers that pointed at dropped entries", () => {
    const messages: ChatMessage[] = [user("origin")];
    for (let index = 1; index < 20; index += 1) messages.push(assistant(`entry-${index}`));

    const state = {
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 5,
      messages,
      expandedThinking: [2, 3],
      focusedMessageIndex: 3,
      toolChange: { id: "tool-3", index: 3, revision: 1 },
      subagentChange: { id: "subagent-2", index: 2, revision: 1 },
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    assert.deepEqual(pruned.expandedThinking, []);
    assert.equal(pruned.focusedMessageIndex, -1);
    assert.equal(pruned.toolChange, undefined);
    assert.equal(pruned.subagentChange, undefined);
  });

  it("does not reallocate view state when nothing is trimmed", () => {
    const messages = [user("a"), assistant("b")];
    const expandedThinking = [1];
    const state = {
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 10,
      messages,
      expandedThinking,
      focusedMessageIndex: 1,
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    assert.equal(pruned, state, "the fast path preserves state identity when no cap is hit");
    assert.equal(pruned.messages, messages, "same array reference");
    assert.equal(pruned.expandedThinking, expandedThinking, "same expanded list reference");
    assert.equal(pruned.focusedMessageIndex, 1);
    assert.equal(pruned.transcriptOffloadNotified, false, "no notice without trimming");
  });

  it("caps long-lived step/tool arrays in flow layouts without offloading", () => {
    const toolCalls = Array.from({ length: 620 }, (_, index) => ({
      kind: "tool_call" as const,
      id: `tool-${index}`,
      name: "read",
      args: "{}",
      rawArgs: {},
      status: "done" as const,
      startedAt: index,
    }));
    const state = {
      ...createInitialState("test-model", "document"),
      transcriptOffloadThreshold: 0,
      messages: toolCalls,
      toolCards: toolCalls.map((call) => ({
        id: call.id,
        name: call.name,
        args: call.args,
        status: "done" as const,
        startedAt: call.startedAt,
      })),
      steps: toolCalls.map((call) => ({
        id: call.id,
        label: call.name,
        status: "done" as const,
      })),
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    assert.equal(pruned.messages, state.messages, "the full transcript stays in memory");
    assert.equal(pruned.steps.length, 500);
    assert.equal(pruned.toolCards.length, 500);
    assert.equal(pruned.steps[0]?.id, "tool-120");
    assert.equal(pruned.toolCards[0]?.id, "tool-120");
  });

  it("caps tool index maps but keeps a still-running card addressable", () => {
    const toolCalls = Array.from({ length: 620 }, (_, index) => ({
      kind: "tool_call" as const,
      id: `tool-${index}`,
      name: "read",
      args: "{}",
      rawArgs: {},
      status: index === 0 ? "running" as const : "done" as const,
      startedAt: index,
    }));
    const state = {
      ...createInitialState("test-model", "document"),
      transcriptOffloadThreshold: 0,
      messages: toolCalls,
      toolById: Object.fromEntries(toolCalls.map((call) => [call.id, call])),
      toolIndexById: Object.fromEntries(toolCalls.map((call, index) => [call.id, index])),
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    const keys = Object.keys(pruned.toolIndexById);
    assert.equal(keys.length, 500, "index map is bounded like the other dictionaries");
    assert.equal(pruned.toolIndexById["tool-0"], 0, "a long-running tool keeps its index");
    assert.equal(pruned.toolIndexById["tool-619"], 619, "the newest tool keeps its index");
    assert.equal(pruned.toolIndexById["tool-1"], undefined, "old completed entries are dropped");
  });

  it("appends one English notice the first time history is trimmed", () => {
    const messages: ChatMessage[] = [user("origin")];
    for (let index = 1; index < 20; index += 1) messages.push(assistant(`entry-${index}`));

    const state = {
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 5,
      messages,
    };

    const pruned = pruneTranscriptAndDictionaries(state);
    const last = pruned.messages.at(-1);
    assert.equal(last?.kind, "notice", "notice appended at the tail");
    assert.equal(pruned.transcriptOffloadNotified, true);
    if (last?.kind === "notice") {
      assert.equal(last.title, "Transcript window");
      assert.match(last.text, /in-memory window/);
      // Must not claim the history is fully recoverable.
      assert.doesNotMatch(last.text, /all history|fully preserved/i);
    }
    // The notice is appended, so every retained message keeps its content and
    // order; only the tail gained one entry.
    assert.equal(pruned.messages[0]?.kind, "user");
    assert.deepEqual(pruned.messages.slice(0, -1), [user("origin"), ...messages.slice(-5)]);
  });

  it("does not append a second notice on later trims", () => {
    const messages: ChatMessage[] = [user("origin")];
    for (let index = 1; index < 20; index += 1) messages.push(assistant(`entry-${index}`));

    const first = pruneTranscriptAndDictionaries({
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 5,
      messages,
    });
    assert.equal(first.transcriptOffloadNotified, true);

    const second = pruneTranscriptAndDictionaries({
      ...first,
      messages: [...first.messages, assistant("entry-20")],
    });
    const notices = second.messages.filter((message) => message.kind === "notice");
    assert.equal(notices.length, 1, "notice is one-time per session");
  });

  it("keeps the one-time notice visible after further trims", () => {
    const messages: ChatMessage[] = [user("origin")];
    for (let index = 1; index < 20; index += 1) messages.push(assistant(`entry-${index}`));

    let state = pruneTranscriptAndDictionaries({
      ...createInitialState("test-model", "alternate"),
      transcriptOffloadThreshold: 5,
      messages,
    });
    assert.equal(state.messages.at(-1)?.kind, "notice");

    // Keep appending: the notice sits at the tail and would be pushed out of
    // the retained window without explicit pinning.
    for (let index = 20; index < 40; index += 1) {
      state = pruneTranscriptAndDictionaries({
        ...state,
        messages: [...state.messages, assistant(`entry-${index}`)],
      });
    }

    const notices = state.messages.filter(
      (message) => message.kind === "notice" && message.title === "Transcript window",
    );
    assert.equal(notices.length, 1, "the explanation survives later trims");
  });
});

describe("session-level offload policy", () => {
  it("bakes the layout-aware threshold into the initial state", () => {
    assert.equal(
      createInitialState("test-model", "alternate").transcriptOffloadThreshold,
      ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT,
    );
    assert.equal(createInitialState("test-model", "document").transcriptOffloadThreshold, 0);
    assert.equal(createInitialState("test-model", "inline").transcriptOffloadThreshold, 0);
  });

  it("keeps the threshold across RESET and RESTORE_SESSION", () => {
    const initial = createInitialState("test-model", "alternate");
    const reset = tuiReducer(initial, { type: "RESET" });
    assert.equal(reset.transcriptOffloadThreshold, ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT);

    const restored = tuiReducer(initial, {
      type: "RESTORE_SESSION",
      history: [],
      permissionMode: "plan",
    });
    assert.equal(restored.transcriptOffloadThreshold, ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT);
  });

  it("resets the one-time notice flag on RESET but keeps it across RESTORE_SESSION", () => {
    const notified = { ...createInitialState("test-model", "alternate"), transcriptOffloadNotified: true };
    const reset = tuiReducer(notified, { type: "RESET" });
    assert.equal(reset.transcriptOffloadNotified, false, "RESET starts a fresh UI session");

    const restored = tuiReducer(notified, {
      type: "RESTORE_SESSION",
      history: [],
      permissionMode: "plan",
    });
    assert.equal(restored.transcriptOffloadNotified, true, "same UI session keeps the flag");
  });

  it("applies the cap to restored history, not just live turns", () => {
    const initial = { ...createInitialState("test-model", "alternate"), transcriptOffloadThreshold: 4 };
    const history = Array.from({ length: 20 }, (_, index) => ({
      role: "user" as const,
      content: `restored-${index}`,
    }));

    const restored = tuiReducer(initial, {
      type: "RESTORE_SESSION",
      history,
      permissionMode: "plan",
    });

    assert.ok(restored.messages.length <= 5, `bounded restore, got ${restored.messages.length}`);
    assert.equal(restored.messages[0]?.kind, "user");
    if (restored.messages[0]?.kind === "user") assert.equal(restored.messages[0].text, "restored-0");
  });

  it("offloads through the reducer using the session threshold", () => {
    let state = createInitialState("test-model", "alternate");
    state = { ...state, transcriptOffloadThreshold: 4 };
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "origin" });

    for (let turn = 0; turn < 10; turn += 1) {
      state = tuiReducer(state, { type: "USER_MESSAGE", text: `user-${turn}` });
      state = tuiReducer(state, {
        type: "LOOP_EVENT",
        event: { type: "assistant", message: { role: "assistant", content: `assistant-${turn}` } },
      });
    }

    // origin + the newest window, plus the pinned one-time notice.
    const retained = state.messages.filter(
      (message) => !(message.kind === "notice" && message.title === "Transcript window"),
    );
    assert.ok(retained.length <= 5, `bounded transcript, got ${retained.length}`);
    assert.equal(
      state.messages.filter(
        (message) => message.kind === "notice" && message.title === "Transcript window",
      ).length,
      1,
      "one pinned explanation",
    );
    assert.equal(state.messages[0]?.kind, "user");
    if (state.messages[0]?.kind === "user") assert.equal(state.messages[0].text, "origin");
  });
});
