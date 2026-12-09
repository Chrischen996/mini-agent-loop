/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { it } from "node:test";
import React, { useRef } from "react";
import { useKeyboardHandler } from "../src/tui/hooks/useKeyboardHandler.ts";
import type { TuiAction } from "../src/tui/state.ts";

const render = (await import("ink-testing-library")).render;

/**
 * Write Ctrl+G until the handler reacts.
 *
 * `render()` returns before the hook's `useInput` subscription is installed, so
 * a single write can land while Ink is still mounting and be dropped. Under a
 * fully parallel test run that mount window widens and the keypress is lost.
 * Re-sending is safe here because the assertion is "the chord was handled at
 * least once": the harness only records the promotion.
 */
async function pressCtrlGUntilHandled(view: { stdin: { write: (data: string) => void } }, handled: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!handled()) {
    if (Date.now() > deadline) assert.fail("Ctrl+G never reached backgroundForegroundTask");
    view.stdin.write("\x07");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it("Ctrl+G promotes the foreground command through the TUI keyboard handler", async () => {
  const actions: TuiAction[] = [];
  let promoted = false;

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
      dispatch: (action) => actions.push(action),
      acMode: null,
      state: { busy: true, phase: "tools" },
      feedHeight: 10,
      handleAutocompleteKey: () => false,
      suppressInputEchoRef: useRef(false),
      pendingPermissionRef: useRef(false),
      backgroundForegroundTask: async () => {
        promoted = true;
        return "bg_123abc";
      },
    });
    return React.createElement(React.Fragment);
  }

  const view = render(React.createElement(KeyboardHarness));
  try {
    await pressCtrlGUntilHandled(view, () => promoted);
    // The notice is dispatched from a promise callback, so it may land a tick
    // after `promoted` flips.
    const deadline = Date.now() + 2000;
    while (!actions.some((action) => action.type === "ADD_NOTICE"
      && action.title === "Background task"
      && action.text.includes("bg_123abc"))) {
      assert.ok(Date.now() < deadline, "the promoted task id was never announced");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    view.cleanup();
  }
});
