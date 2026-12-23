import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTerminalRenderLines } from "../src/tui/terminal-render-model.ts";
import { messagePhysicalRows } from "../src/tui/message-rows.ts";
import { transcriptRows } from "../src/tui/transcript-lines.ts";
import { searchTranscript } from "../src/tui/transcript-search.ts";
import { createInitialState, tuiReducer, type ChatMessage } from "../src/tui/state.ts";

type AskUserToolCall = Extract<ChatMessage, { kind: "tool_call" }>;

const askUserCall = (): AskUserToolCall => ({
  kind: "tool_call",
  id: "ask-1",
  name: "ask_user",
  args: '{"question":"Which file?","options":["a.ts"]}',
  rawArgs: { question: "Which file?", options: ["a.ts"] },
  status: "done",
  result: "Asked the user: Which file?",
  startedAt: 0,
  durationMs: 1,
});

describe("ask_user protocol projection", () => {
  it("is absent from physical, ANSI, and scrollback transcript rows", () => {
    const message = askUserCall();
    const physical = messagePhysicalRows(message, 0, {
      width: 80,
      thinkingMode: "summary",
      expanded: false,
      focused: false,
    }).map((row) => row.text);
    assert.deepEqual(physical, []);

    let state = tuiReducer(createInitialState("test-model"), {
      type: "LOOP_EVENT",
      event: { type: "tool_start", call: { id: "ask-1", name: "ask_user", arguments: message.rawArgs } },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "ask-1", name: "ask_user", arguments: message.rawArgs },
        result: { content: "Asked the user: Which file?", isError: false },
      },
    });
    assert.deepEqual(state.messages, []);
    assert.deepEqual(state.steps, []);
    assert.deepEqual(state.toolCards, []);

    const ansi = buildTerminalRenderLines(state, { width: 80, includeStatus: false })
      .map((line) => `${line.prefix ?? ""}${line.text}`)
      .join("\n");
    assert.doesNotMatch(ansi, /Ask User/);
    assert.doesNotMatch(ansi, /Which file\?/);

    const scrollback = transcriptRows({ messages: [message], width: 80, height: 100 })
      .map((row) => row.text)
      .join("\n");
    assert.doesNotMatch(scrollback, /Ask User/);
  });

  it("is not returned by transcript search", () => {
    assert.deepEqual(searchTranscript([askUserCall()], "a.ts"), []);
  });

  it("hides provider-namespaced ask_user tool events", () => {
    let state = tuiReducer(createInitialState("test-model"), {
      type: "LOOP_EVENT",
      event: {
        type: "tool_start",
        call: { id: "ask-2", name: "functions.ask_user", arguments: { question: "Which?" } },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "ask-2", name: "functions.ask_user", arguments: { question: "Which?" } },
        result: { content: "Asked the user: Which?", isError: false },
      },
    });
    assert.deepEqual(state.messages, []);
    assert.deepEqual(state.steps, []);
    assert.deepEqual(state.toolCards, []);
  });
});
