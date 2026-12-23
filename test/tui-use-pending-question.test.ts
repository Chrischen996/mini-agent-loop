/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { it } from "node:test";
import React, { type MutableRefObject } from "react";
import { usePendingQuestion } from "../src/tui/hooks/usePendingQuestion.ts";
import type { QuestionDecision } from "../src/tui/hooks/usePendingQuestion.ts";
import { createInitialState, type TuiAction, type TuiState } from "../src/tui/state.ts";

const render = (await import("ink-testing-library")).render;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

type Harness = {
  actions: TuiAction[];
  submitted: string[];
  pendingQuestion?: TuiState["pendingQuestion"];
  skipPersistence?: Promise<void>;
  skipped?: number;
  modelChanges?: number;
};

/** Mount the hook and capture its `resolveQuestion` for direct invocation. */
function mountQuestion(harness: Harness) {
  let resolveQuestion: ((decision: QuestionDecision) => Promise<void>) | undefined;

  function QuestionHarness(): React.ReactElement {
    const stateRef = {
      current: { ...createInitialState("test-model"), pendingQuestion: harness.pendingQuestion },
    } as MutableRefObject<TuiState>;
    const handleSubmitRef = {
      current: async (text: string) => {
        harness.submitted.push(text);
      },
    } as MutableRefObject<(text: string) => Promise<void>>;
    const actions = usePendingQuestion({
      stateRef,
      dispatch: (action) => harness.actions.push(action),
      handleSubmitRef,
      onQuestionSkipped: async () => {
        await harness.skipPersistence;
        harness.skipped = (harness.skipped ?? 0) + 1;
      },
      onChangeCoderModel: () => {
        harness.modelChanges = (harness.modelChanges ?? 0) + 1;
      },
    });
    resolveQuestion = actions.resolveQuestion;
    return React.createElement(React.Fragment);
  }

  const view = render(React.createElement(QuestionHarness));
  return {
    view,
    resolve: (decision: QuestionDecision) => resolveQuestion?.(decision),
  };
}

const question = (overrides: Record<string, unknown> = {}) => ({
  question: "Which file?",
  options: ["a.ts", "b.ts"],
  cursor: 0,
  selected: [],
  ...overrides,
});

it("move decision dispatches the cursor action only", async () => {
  const harness: Harness = { actions: [], submitted: [], pendingQuestion: question() };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "move", delta: -1 });
    assert.deepEqual(harness.actions, [{ type: "MOVE_QUESTION_CURSOR", delta: -1 }]);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("select decision toggles an option through the reducer action", async () => {
  const harness: Harness = { actions: [], submitted: [], pendingQuestion: question() };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "select", index: 1 });
    assert.deepEqual(harness.actions, [{ type: "TOGGLE_QUESTION_OPTION", index: 1 }]);
  } finally {
    view.cleanup();
  }
});

it("action decisions run local cascade commands instead of submitting model text", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({
      question: "Which coder?",
      options: ["Use saved: alpha", "Configure dedicated coder", "Cancel"],
      actions: ["/model-role coder alpha\n/specdev-confirm", "/specdev-model ", ""],
    }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer", index: 0 });
    for (let attempt = 0; attempt < 20 && harness.submitted.length < 2; attempt += 1) await settle();
    assert.deepEqual(harness.submitted, ["/model-role coder alpha", "/specdev-confirm"]);
  } finally {
    view.cleanup();
  }
});

it("an empty action cancels without submitting a model prompt", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({
      question: "Which coder?",
      options: ["Cancel"],
      actions: [""],
    }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer", index: 0 });
    await settle();
    assert.deepEqual(harness.actions, [{ type: "CLEAR_QUESTION" }]);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("dismiss clears the question and adds a notice", async () => {
  const harness: Harness = { actions: [], submitted: [], pendingQuestion: question() };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    await resolve({ kind: "dismiss" });
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION", "ADD_NOTICE"]);
    assert.deepEqual(harness.submitted, []);
    assert.equal(harness.skipped, 1);
  } finally {
    view.cleanup();
  }
});

it("answer submits the highlighted option as a prompt", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ cursor: 1 }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer" });
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION"]);
    assert.equal(harness.submitted.length, 1);
    assert.match(harness.submitted[0]!, /<answer>b\.ts<\/answer>/);
    assert.match(harness.submitted[0]!, /Which file\?/);
  } finally {
    view.cleanup();
  }
});

it("explicit answer index wins over the cursor", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ cursor: 1 }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer", index: 0 });
    assert.match(harness.submitted[0]!, /<answer>a\.ts<\/answer>/);
  } finally {
    view.cleanup();
  }
});

it("multi-select answer joins every selected option in order", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({
      question: "Which files?",
      options: ["a.ts", "b.ts", "c.ts"],
      multiSelect: true,
      selected: [2, 0],
    }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer" });
    assert.match(harness.submitted[0]!, /<answer>a\.ts, c\.ts<\/answer>/);
  } finally {
    view.cleanup();
  }
});

it("free-form answer without options submits nothing", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: { question: "Name?", cursor: 0, selected: [] },
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer" });
    assert.deepEqual(harness.submitted, []);
    assert.deepEqual(harness.actions, []);
  } finally {
    view.cleanup();
  }
});

it("other clears the question without submitting a canned answer", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ cursor: 2 }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "other" });
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION"]);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("opens coder model setup without consuming the spec clarification", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({
      title: "Requirement clarification",
      options: [],
      workflow: "specdev-clarification",
    }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "change-coder-model" });
    assert.equal(harness.modelChanges, 1);
    assert.deepEqual(harness.actions, []);
    assert.deepEqual(harness.submitted, []);
    assert.equal(harness.skipped, undefined);
  } finally {
    view.cleanup();
  }
});

it("answer on the other row does not submit a canned answer", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ cursor: 2 }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer" });
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION"]);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("answer on the other row of a multi-select question also returns to typing", async () => {
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ multiSelect: true, selected: [0], cursor: 2 }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "answer" });
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION"]);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("does nothing when no question is pending", async () => {
  const harness: Harness = { actions: [], submitted: [] };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    resolve({ kind: "dismiss" });
    resolve({ kind: "answer" });
    assert.deepEqual(harness.actions, []);
    assert.deepEqual(harness.submitted, []);
  } finally {
    view.cleanup();
  }
});

it("a skip notifies the owner so a spec capture can be released", async () => {
  let finishPersistence!: () => void;
  const harness: Harness = {
    actions: [],
    submitted: [],
    pendingQuestion: question({ title: "Requirement clarification" }),
    skipPersistence: new Promise<void>((resolve) => { finishPersistence = resolve; }),
  };
  const { view, resolve } = mountQuestion(harness);
  try {
    await settle();
    const dismissal = resolve({ kind: "dismiss" });
    assert.equal(harness.skipped, undefined, "the skip waits for persistence to finish");
    finishPersistence();
    await dismissal;
    assert.equal(harness.skipped, 1);
    assert.deepEqual(harness.actions.map((action) => action.type), ["CLEAR_QUESTION", "ADD_NOTICE"]);
  } finally {
    view.cleanup();
  }
});
