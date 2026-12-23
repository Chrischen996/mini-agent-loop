import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, tuiReducer, type TuiState } from "../src/tui/state.ts";

const baseState = (): TuiState => createInitialState("test-model");

const withQuestion = (overrides: Record<string, unknown> = {}): TuiState => ({
  ...baseState(),
  pendingQuestion: {
    question: "Which file?",
    options: ["a.ts", "b.ts", "c.ts"],
    cursor: 0,
    selected: [],
    ...overrides,
  },
} as TuiState);

describe("question state", () => {
  it("opens from a user_question loop event", () => {
    const state = tuiReducer(baseState(), {
      type: "LOOP_EVENT",
      event: { type: "user_question", question: "Which branch?", options: ["main", "dev"] },
    });
    assert.equal(state.pendingQuestion?.question, "Which branch?");
    assert.equal(state.pendingQuestion?.cursor, 0);
    assert.deepEqual(state.pendingQuestion?.selected, []);
    assert.match(state.status, /Answer the question/);
  });

  it("starts on the first recommended option and keeps the card title", () => {
    const state = tuiReducer(baseState(), {
      type: "LOOP_EVENT",
      event: {
        type: "user_question",
        title: "Requirement clarification",
        question: "Which cache?",
        options: ["Redis", "SQLite"],
        recommended: [1],
        workflow: "specdev-clarification",
      },
    });
    assert.equal(state.pendingQuestion?.title, "Requirement clarification");
    assert.equal(state.pendingQuestion?.cursor, 1);
    assert.deepEqual(state.pendingQuestion?.recommended, [1]);
    assert.equal(state.pendingQuestion?.workflow, "specdev-clarification");
  });

  it("keeps a free-form question without options", () => {
    const state = tuiReducer(baseState(), {
      type: "LOOP_EVENT",
      event: { type: "user_question", question: "What should I name it?" },
    });
    assert.equal(state.pendingQuestion?.options, undefined);
    assert.match(state.status, /in the prompt/);
  });

  it("clears a pending question when the user's answer starts a turn", () => {
    const state = tuiReducer(withQuestion({ options: undefined }), {
      type: "USER_MESSAGE",
      text: "Use Redis",
    });
    assert.equal(state.pendingQuestion, undefined);
    assert.equal(state.busy, true);
  });

  it("moves the cursor with wrap-around", () => {
    const down = tuiReducer(withQuestion(), { type: "MOVE_QUESTION_CURSOR", delta: 1 });
    assert.equal(down.pendingQuestion?.cursor, 1);
    const other = tuiReducer(withQuestion({ cursor: 2 }), { type: "MOVE_QUESTION_CURSOR", delta: 1 });
    assert.equal(other.pendingQuestion?.cursor, 3);
    const wrapped = tuiReducer(withQuestion({ cursor: 3 }), { type: "MOVE_QUESTION_CURSOR", delta: 1 });
    assert.equal(wrapped.pendingQuestion?.cursor, 0);
    const back = tuiReducer(withQuestion({ cursor: 0 }), { type: "MOVE_QUESTION_CURSOR", delta: -1 });
    assert.equal(back.pendingQuestion?.cursor, 3);
  });

  it("ignores cursor moves without options", () => {
    const state = withQuestion({ options: undefined });
    assert.equal(tuiReducer(state, { type: "MOVE_QUESTION_CURSOR", delta: 1 }), state);
  });

  it("toggles a multi-select option and follows the cursor", () => {
    const once = tuiReducer(withQuestion({ multiSelect: true }), { type: "TOGGLE_QUESTION_OPTION", index: 2 });
    assert.deepEqual(once.pendingQuestion?.selected, [2]);
    assert.equal(once.pendingQuestion?.cursor, 2);
    const twice = tuiReducer(once, { type: "TOGGLE_QUESTION_OPTION", index: 2 });
    assert.deepEqual(twice.pendingQuestion?.selected, []);
  });

  it("ignores an out-of-range option", () => {
    const state = withQuestion();
    assert.equal(tuiReducer(state, { type: "TOGGLE_QUESTION_OPTION", index: 9 }), state);
  });

  it("clears the question and resets the status", () => {
    const state = tuiReducer(withQuestion(), { type: "CLEAR_QUESTION" });
    assert.equal(state.pendingQuestion, undefined);
    assert.equal(state.status, "Ready");
  });

  it("keeps an unrelated status when clearing", () => {
    const state = { ...withQuestion(), status: "Working…" } as TuiState;
    assert.equal(tuiReducer(state, { type: "CLEAR_QUESTION" }).status, "Working…");
  });

  it("restores a persisted question with fresh view state", () => {
    const state = tuiReducer(baseState(), {
      type: "RESTORE_SESSION",
      history: [],
      permissionMode: "plan",
      pendingQuestion: {
        question: "Which branch?",
        options: ["main", "dev"],
        multiSelect: true,
        reason: "two match",
      },
    });
    assert.deepEqual(state.pendingQuestion, {
      question: "Which branch?",
      options: ["main", "dev"],
      multiSelect: true,
      reason: "two match",
      cursor: 0,
      selected: [],
    });
  });

  it("restores a recommended question onto its recommendation", () => {
    const state = tuiReducer(baseState(), {
      type: "RESTORE_SESSION",
      history: [],
      permissionMode: "plan",
      pendingQuestion: {
        question: "Which cache?",
        options: ["Redis", "SQLite"],
        recommended: [1],
      },
    });
    assert.equal(state.pendingQuestion?.cursor, 1);
  });

  it("restores no question when the snapshot has none", () => {
    const state = tuiReducer(withQuestion(), {
      type: "RESTORE_SESSION",
      history: [],
      permissionMode: "plan",
    });
    assert.equal(state.pendingQuestion, undefined);
  });
});
