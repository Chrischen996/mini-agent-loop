/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { it } from "node:test";
import React, { useRef, useState } from "react";
import { useKeyboardHandler } from "../src/tui/hooks/useKeyboardHandler.ts";
import type { QuestionDecision } from "../src/tui/hooks/usePendingQuestion.ts";
import type { TuiAction } from "../src/tui/state.ts";

const render = (await import("ink-testing-library")).render;

type Harness = {
  decisions: QuestionDecision[];
  actions: TuiAction[];
  pendingQuestion: { options?: string[]; cursor: number; workflow?: "specdev-clarification" };
  acMode?: string | null;
  autocompleteKeys?: number;
  isInputEchoSuppressed?: () => boolean;
  onDecision?: (decision: QuestionDecision, setAcMode: (mode: string | null) => void) => void;
};

function mount(harness: Harness) {
  function KeyboardHarness(): React.ReactElement {
    const [acMode, setAcMode] = useState<string | null>(harness.acMode ?? null);
    const suppressInputEchoRef = useRef(false);
    harness.isInputEchoSuppressed = () => suppressInputEchoRef.current;
    useKeyboardHandler({
      exit: () => {},
      abortRef: useRef(new AbortController()),
      copyResolvedText: async () => {},
      pasteImage: async () => false,
      getPermissionManager: () => ({ getMode: () => "plan" }) as never,
      historyRef: useRef([]),
      adjustThinkingLevel: () => {},
      resolvePendingPermission: () => false,
      resolveQuestion: (decision) => {
        harness.decisions.push(decision);
        harness.onDecision?.(decision, setAcMode);
      },
      dispatch: (action) => harness.actions.push(action),
      acMode,
      state: { busy: false, phase: "idle", pendingQuestion: harness.pendingQuestion },
      feedHeight: 10,
      handleAutocompleteKey: () => {
        harness.autocompleteKeys = (harness.autocompleteKeys ?? 0) + 1;
        return true;
      },
      suppressInputEchoRef,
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

it("opens the coder model flow from a spec clarification card", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["Redis", "SQLite"], cursor: 0, workflow: "specdev-clarification" },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("m");
    await settle();
    assert.deepEqual(harness.decisions, [{ kind: "change-coder-model" }]);
  } finally {
    view.cleanup();
  }
});

it("passes m/M through from a free-form spec clarification", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { cursor: 0, workflow: "specdev-clarification" },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("mM");
    await settle();
    assert.deepEqual(harness.decisions, []);
    assert.equal(harness.isInputEchoSuppressed?.(), false, "typed letters remain available to the prompt");
  } finally {
    view.cleanup();
  }
});

it("opens the model picker without consuming the spec clarification", async () => {
  const question = { options: ["Redis", "SQLite"], cursor: 0, workflow: "specdev-clarification" as const };
  let activeMode: string | null = null;
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: question,
    onDecision: (decision, setAcMode) => {
      if (decision.kind === "change-coder-model") {
        activeMode = "model-picker";
        setAcMode("model-picker");
      }
    },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("m");
    await settle();
    assert.deepEqual(harness.decisions, [{ kind: "change-coder-model" }]);
    assert.equal(activeMode, "model-picker");
    assert.equal(harness.pendingQuestion, question, "the card remains available after opening model setup");

    // Once the model picker owns the prompt, option keys must not answer the
    // suspended clarification card.
    view.stdin.write("1");
    await settle();
    assert.equal(harness.autocompleteKeys, 1, "model picker receives the next key");
    assert.deepEqual(harness.decisions, [{ kind: "change-coder-model" }]);
  } finally {
    view.cleanup();
  }
});

it("keeps M swallowed for ordinary questions", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["Redis", "SQLite"], cursor: 0 },
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("m");
    await settle();
    assert.deepEqual(harness.decisions, []);
  } finally {
    view.cleanup();
  }
});

it("routes prompt input to autocomplete while the question card is suspended", async () => {
  const harness: Harness = {
    decisions: [],
    actions: [],
    pendingQuestion: { options: ["Redis", "SQLite"], cursor: 0, workflow: "specdev-clarification" },
    acMode: "command",
  };
  const view = mount(harness);
  try {
    await settle();
    view.stdin.write("x");
    await settle();
    assert.equal(harness.autocompleteKeys, 1);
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
