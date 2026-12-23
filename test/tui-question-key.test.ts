import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveQuestionKey } from "../src/tui/hooks/question-key.ts";

const options = ["a.ts", "b.ts", "c.ts"];

describe("resolveQuestionKey", () => {
  it("passes through when there is no pending question", () => {
    assert.deepEqual(resolveQuestionKey("x", {}, undefined), { kind: "pass" });
  });

  it("free-form questions only own Esc", () => {
    assert.deepEqual(resolveQuestionKey("", { escape: true }, { options: [] }), {
      kind: "decision",
      decision: { kind: "dismiss" },
    });
    assert.deepEqual(resolveQuestionKey("h", {}, { options: [] }), { kind: "pass" });
    assert.deepEqual(resolveQuestionKey("", { return: true }, { options: [] }), { kind: "pass" });
  });

  it("passes m/M through for a free-form spec clarification", () => {
    assert.deepEqual(
      resolveQuestionKey("m", {}, { options: [], workflow: "specdev-clarification" }),
      { kind: "pass" },
    );
    assert.deepEqual(
      resolveQuestionKey("M", {}, { workflow: "specdev-clarification" }),
      { kind: "pass" },
    );
  });

  it("opens coder model setup from an option spec clarification", () => {
    assert.deepEqual(
      resolveQuestionKey("m", {}, { options: ["Redis", "SQLite"], workflow: "specdev-clarification" }),
      { kind: "decision", decision: { kind: "change-coder-model" } },
    );
  });

  it("maps escape to dismiss", () => {
    assert.deepEqual(resolveQuestionKey("", { escape: true }, { options }), {
      kind: "decision",
      decision: { kind: "dismiss" },
    });
  });

  it("maps arrows to cursor moves", () => {
    assert.deepEqual(resolveQuestionKey("", { upArrow: true }, { options }), {
      kind: "decision",
      decision: { kind: "move", delta: -1 },
    });
    assert.deepEqual(resolveQuestionKey("", { downArrow: true }, { options }), {
      kind: "decision",
      decision: { kind: "move", delta: 1 },
    });
  });

  it("maps Enter to answer the highlighted option", () => {
    assert.deepEqual(resolveQuestionKey("", { return: true }, { options }), {
      kind: "decision",
      decision: { kind: "answer" },
    });
  });

  it("maps a digit to answering that option", () => {
    assert.deepEqual(resolveQuestionKey("2", {}, { options }), {
      kind: "decision",
      decision: { kind: "answer", index: 1 },
    });
  });

  it("swallows an out-of-range digit", () => {
    assert.deepEqual(resolveQuestionKey("9", {}, { options }), { kind: "swallow" });
  });

  it("swallows unmapped characters while options own the keyboard", () => {
    assert.deepEqual(resolveQuestionKey("z", {}, { options }), { kind: "swallow" });
    assert.deepEqual(resolveQuestionKey("", { ctrl: true }, { options }), { kind: "swallow" });
  });
});
