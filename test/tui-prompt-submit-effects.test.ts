import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Dispatch } from "react";
import { applyPromptSubmit, type PromptSubmitHandlers } from "../src/tui/session/prompt-submit-effects.ts";
import type { PromptSubmitDecision } from "../src/tui/session/prompt-submit.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { AcMode } from "../src/tui/input-utils.ts";

type Harness = {
  handlers: PromptSubmitHandlers;
  calls: string[];
  input: () => string;
  acMode: () => AcMode;
  notices: () => { title: string | undefined; text: string }[];
};

function makeHarness(): Harness {
  const calls: string[] = [];
  let input = "typed";
  let acMode: AcMode = "command";
  const notices: { title: string | undefined; text: string }[] = [];
  const handlers: PromptSubmitHandlers = {
    dispatch: ((action: TuiAction) => {
      if (action.type === "ADD_NOTICE") notices.push({ title: action.title, text: action.text });
    }) as Dispatch<TuiAction>,
    cwd: process.cwd(),
    setInput: (value) => { input = value; calls.push(`input:${value}`); },
    setAcMode: (mode) => { acMode = mode; calls.push(`ac:${String(mode)}`); },
    acceptCommand: (index) => calls.push(`accept-command:${index}`),
    acceptFile: (index) => calls.push(`accept-file:${index}`),
    acceptSession: (index) => calls.push(`accept-session:${index}`),
    activateConfiguredProfile: (name) => calls.push(`profile:${name}`),
    addCustomModel: () => calls.push("add-custom-model"),
    selectModel: (reference) => calls.push(`model:${reference}`),
    recordHistory: (value) => calls.push(`history:${value}`),
    submit: (value) => calls.push(`submit:${value}`),
  };
  return { handlers, calls, input: () => input, acMode: () => acMode, notices: () => notices };
}

const apply = (decision: PromptSubmitDecision, h: Harness, acIndex = 0) =>
  applyPromptSubmit(decision, acIndex, h.handlers);

describe("applyPromptSubmit", () => {
  it("leaves everything untouched when the overlay owns the screen", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "ignore" }, h), false);
    assert.deepEqual(h.calls, []);
    assert.equal(h.input(), "typed");
  });

  it("clears the prompt before reading the diff", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "open-diff", path: "src/a.ts" }, h), true);
    assert.deepEqual(h.calls, ["ac:null", "input:"]);
    assert.equal(h.acMode(), null);
  });

  it("just clears the prompt when the diff selection is empty", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "open-diff", path: undefined }, h), true);
    assert.deepEqual(h.calls, ["ac:null", "input:"]);
  });

  it("forwards the highlighted index to the completion handlers", () => {
    const h = makeHarness();
    apply({ kind: "accept-command" }, h, 2);
    apply({ kind: "accept-file" }, h, 5);
    assert.deepEqual(h.calls, ["accept-command:2", "accept-file:5"]);
  });

  it("forwards the highlighted session index to the session handler", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "accept-session", index: 3 }, h), true);
    assert.deepEqual(h.calls, ["accept-session:3"]);
  });

  it("activates the chosen profile without submitting text", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "activate-profile", name: "work" }, h), true);
    assert.deepEqual(h.calls, ["profile:work"]);
  });

  it("selects the chosen catalog model", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "select-model", reference: "anthropic/claude-sonnet-4" }, h), true);
    assert.deepEqual(h.calls, ["model:anthropic/claude-sonnet-4"]);
  });

  it("opens the add-custom-model wizard", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "add-custom-model" }, h), true);
    assert.deepEqual(h.calls, ["add-custom-model"]);
  });

  it("records history before submitting a real prompt", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "submit", value: "hello", recordHistory: true }, h), true);
    assert.deepEqual(h.calls, ["history:hello", "submit:hello"]);
  });

  it("submits without recording history when the decision says so", () => {
    const h = makeHarness();
    assert.equal(apply({ kind: "submit", value: "hello", recordHistory: false }, h), true);
    assert.deepEqual(h.calls, ["submit:hello"]);
  });
});
