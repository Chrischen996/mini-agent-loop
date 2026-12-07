import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SteeringQueue, parseSteerCommand, steeringDisplayText } from "../src/tui/steering-queue.ts";
import { createInitialState, tuiReducer } from "../src/tui/state.ts";

describe("/now steering command", () => {
  it("extracts the payload", () => {
    assert.deepEqual(parseSteerCommand("/now use tabs"), { text: "use tabs" });
    assert.deepEqual(parseSteerCommand("  /now   also check tests  "), { text: "also check tests" });
  });

  it("recognizes the bare command as an empty payload", () => {
    assert.deepEqual(parseSteerCommand("/now"), { text: "" });
    assert.deepEqual(parseSteerCommand("/now   "), { text: "" });
  });

  it("accepts any whitespace separator and ignores case", () => {
    // Tab completion leaves a tab; a pasted command can carry a newline.
    assert.deepEqual(parseSteerCommand("/now\tuse tabs"), { text: "use tabs" });
    assert.deepEqual(parseSteerCommand("/now\nuse tabs"), { text: "use tabs" });
    // Every other slash command is case-insensitive, so this one must be too.
    assert.deepEqual(parseSteerCommand("/NOW use tabs"), { text: "use tabs" });
  });

  it("keeps newlines inside the payload", () => {
    assert.deepEqual(parseSteerCommand("/now line one\nline two"), { text: "line one\nline two" });
  });

  it("leaves every other input alone", () => {
    assert.equal(parseSteerCommand("now use tabs"), undefined);
    // A prefix that only shares the letters must not be captured.
    assert.equal(parseSteerCommand("/nowish later"), undefined);
    assert.equal(parseSteerCommand("/knowledge"), undefined);
    assert.equal(parseSteerCommand(""), undefined);
    assert.equal(parseSteerCommand("plain prompt"), undefined);
  });
});

describe("SteeringQueue", () => {
  it("drains in arrival order and empties itself", () => {
    const queue = new SteeringQueue();
    queue.push("first");
    queue.push("second");
    assert.equal(queue.size, 2);
    assert.deepEqual(queue.takeAll(), ["first", "second"]);
    assert.equal(queue.size, 0);
    // The salvage path calls takeAll() again when a turn ends, so an empty
    // drain must be harmless.
    assert.deepEqual(queue.takeAll(), []);
  });
});

describe("steeringDisplayText", () => {
  it("prefixes a single-line message", () => {
    assert.equal(steeringDisplayText("also check tests"), "\u21b3 also check tests");
  });

  it("collapses a multi-line payload like a normal prompt", () => {
    // Mirrors runSessionTurn's collapse so a pasted block cannot bury the
    // transcript; the full text still reaches the model.
    assert.equal(
      steeringDisplayText("line one\nline two\nline three"),
      "\u21b3 [Collapsed 3 lines / 28 characters]",
    );
    // CRLF counts as one break and its carriage return disappears.
    assert.equal(
      steeringDisplayText("crlf one\r\ncrlf two"),
      "\u21b3 [Collapsed 2 lines / 17 characters]",
    );
  });

  it("counts code points, not UTF-16 units, like the prompt collapse", () => {
    // A regional-indicator emoji is one code point but four UTF-16 units.
    // This matches the existing `[...text].length` convention.
    assert.equal(
      steeringDisplayText("flag \u{1F1E6}\u{1F1E7} x\ny"),
      "\u21b3 [Collapsed 2 lines / 11 characters]",
    );
  });
});

describe("STEER_MESSAGE reducer", () => {
  it("appends the row without restarting the running turn", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "start the task" });
    const turnStartedAt = state.turnStartedAt;
    // Simulate mid-stream output so a reset would be observable.
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "text_delta", text: "partial answer" } as never,
    });
    const streamingBefore = state.streamingText;

    state = tuiReducer(state, { type: "STEER_MESSAGE", text: "also check tests" });

    assert.equal(state.messages.at(-1)?.kind, "user");
    assert.deepEqual(
      state.messages.slice(-2).map((message) => message.kind === "user" ? message.text : message.kind),
      ["start the task", "also check tests"],
    );
    // The turn is still running: streaming, busy flag and task clock all survive.
    assert.equal(state.busy, true);
    assert.equal(state.streamingText, streamingBefore);
    assert.equal(state.turnStartedAt, turnStartedAt);
  });

  it("keeps the running task identity instead of renaming it", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "original task" });
    state = tuiReducer(state, { type: "STEER_MESSAGE", text: "a follow-up" });
    // `goal` names the task in the workflow panel; a follow-up refines it
    // rather than replacing it.
    assert.equal(state.goal, "original task");
    assert.equal(state.taskTitle, "original task");
  });

  it("keeps the collapsed display text separate from the model text", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "STEER_MESSAGE", text: "real body", displayText: "↳ real body" });
    const last = state.messages.at(-1);
    assert.equal(last?.kind, "user");
    if (last?.kind !== "user") return;
    assert.equal(last.text, "real body");
    assert.equal(last.displayText, "↳ real body");
  });
});
