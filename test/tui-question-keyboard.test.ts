/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { it } from "node:test";
import React, { useRef } from "react";
import { useKeyboardHandler } from "../src/tui/hooks/useKeyboardHandler.ts";
import type { QuestionDecision } from "../src/tui/hooks/usePendingQuestion.ts";
import type { TuiAction } from "../src/tui/state.ts";

const render = (await import("ink-testing-library")).render;

type Harness = {
  decisions: QuestionDecision[];
  actions: TuiAction[];
  pendingQuestion: { options?: string[]; cursor: number };
};

function mount(harness: Harness) {
  function KeyboardHarness(): React.ReactElement {
    useKeyboardHandler({
      exit: () => {},
      abortRef: useRef(new AbortController()),
      copyResolvedText: async () => {},
      pasteImage: async () => false,
      getPermissionManager: () => ({ getMode: () => "plan" }) as never,
      historyRef: useRef([]),
      adjustThinkingLevel: () => {},
      resolvePendingPermission: () => false,
      resolveQuestion: (decision) => harness.decisions.push(decision),
      dispatch: (action) => harness.actions.push(action),
      acMode: null,
      state: { busy: false, phase: "idle", pendingQuestion: harness.pendingQuestion },
      feedHeight: 10,
      handleAutocompleteKey: () => false,
      suppressInputEchoRef: useRef(false),
      pendingPermissionRef: useRef(false),
    });
    return React.createElement(React.Fragment);
  }
  return render(React.createElement(KeyboardHarness));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

it("routes down-arrow to a cursor move while a question with options is pending", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["a", "b"], cursor: 0 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("\x1b[B");
    await settle();
    assert.deepEqual(harness.decisions, [{ kind: "move", delta: 1 }]);
  } finally {
    view.cleanup();
  }
});

it("routes Enter to answer and Esc to dismiss", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["a", "b"], cursor: 1 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("\r");
    await settle();
    view.stdin.write("\x1b");
    await settle();
    assert.deepEqual(harness.decisions, [{ kind: "answer" }, { kind: "dismiss" }]);
  } finally {
    view.cleanup();
  }
});

it("routes O and the synthetic row digit to the other decision", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["a", "b"], cursor: 2 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("o");
    await settle();
    view.stdin.write("3");
    await settle();
    assert.deepEqual(harness.decisions, [
      { kind: "other" },
      { kind: "other" },
    ]);
  } finally {
    view.cleanup();
  }
});

it("swallows stray characters while the option list owns the keyboard", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["a", "b"], cursor: 0 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("z");
    await settle();
    assert.deepEqual(harness.decisions, []);
  } finally {
    view.cleanup();
  }
});

it("lets typing reach the prompt for a free-form question", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { cursor: 0 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("hello");
    await settle();
    assert.deepEqual(harness.decisions, []);
    view.stdin.write("\x1b");
    await settle();
    assert.deepEqual(harness.decisions, [{ kind: "dismiss" }]);
  } finally {
    view.cleanup();
  }
});
