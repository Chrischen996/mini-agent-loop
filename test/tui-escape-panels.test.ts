/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { it } from "node:test";
import React, { useRef, useState } from "react";
import { Text, useInput } from "ink";
import { useAutocomplete } from "../src/tui/hooks/useAutocomplete.ts";
import { useKeyboardHandler } from "../src/tui/hooks/useKeyboardHandler.ts";
import { PermissionPanel } from "../src/tui/components/PermissionPanel.tsx";
import { useSessionRuntimeRefs, TUI_PERMISSION_SESSION_ID } from "../src/tui/hooks/useSessionRuntimeRefs.ts";
import { createInitialState } from "../src/tui/state.ts";
import { PermissionManager, type PermissionRequest } from "../src/permissions.ts";
import type { Tool } from "../src/tools/types.ts";
import { createInputStore } from "../src/tui/input-store.ts";

const { render } = await import("ink-testing-library");
const wait = () => new Promise((resolve) => setTimeout(resolve, 160));

for (const initial of ["/", "/help", "/resume"]) {
  it(`Esc dismisses ${initial} until the input changes using the production input store`, async () => {
    let updateInput!: (value: string) => void;
    function Harness() {
      const store = useRef(createInputStore(initial)).current;
      const [, forceRender] = useState(0);
      const setInput = (value: string) => { store.set(value); forceRender((n) => n + 1); };
      updateInput = setInput;
      const ac = useAutocomplete({ inputStore: store, cwd: process.cwd(), setInput,
        resetInputCursorToEnd: () => {}, listSessions: sessions });
      useInput((ch, key) => { ac.handleAutocompleteKey({ ...key, ch }); });
      return React.createElement(Text, null, `${ac.acMode ?? "closed"}|${store.get()}`);
    }
    const sessions = async () => [];
    const view = render(React.createElement(Harness));
    try {
      await wait();
      const expectedMode = initial === "/resume" ? "session-list" : "command";
      assert.equal(view.lastFrame(), `${expectedMode}|${initial}`);
      view.stdin.write("\x1b");
      await wait();
      assert.equal(view.lastFrame(), `closed|${initial}`);
      // Store writes can batch before React handles its next render.
      updateInput("");
      updateInput(initial);
      await wait();
      const stillExpected = initial === "/resume" ? "session-list" : "command";
      assert.equal(view.lastFrame(), `${stillExpected}|${initial}`);
    } finally { view.cleanup(); }
  });
}

it("unmount rejects a pending background permission request", async () => {
  const manager = new PermissionManager("ask", { allowAsk: true });
  const requests: PermissionRequest[] = [];
  const tool: Tool = {
    name: "write",
    description: "write",
    parameters: { type: "object" },
    execute: async () => ({ content: "must not run" }),
  };
  function Harness() {
    const refs = useSessionRuntimeRefs({
      state: createInitialState("test-model"),
      dispatch: () => {},
      conversationId: "permission-unmount-session",
      setInput: () => {},
      systemPromptContext: {},
    });
    refs.permissionManagerRef.current = manager;
    return React.createElement(Text, null, "permission lifecycle");
  }
  const view = render(React.createElement(Harness));
  try {
    await wait();
    const turn = manager.beginTurn(TUI_PERMISSION_SESSION_ID, (request) => requests.push(request));
    let executions = 0;
    const pending = turn.execute({ ...tool, execute: async () => { executions++; return { content: "must not run" }; } }, {});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    view.unmount();
    await assert.rejects(pending, /session closed/i);
    assert.equal(executions, 0);
    turn.close();
  } finally {
    view.cleanup();
  }
});

it("permission approval details expose the full command before a decision", async () => {
  const command = `${"x".repeat(160)} permission-tail-marker`;
  const view = render(React.createElement(PermissionPanel, {
    request: {
      requestId: "permission-details-test",
      sessionId: "permission-details-session",
      tool: "bash",
      arguments: { command },
      risk: "high",
    },
    width: 80,
  }));
  try {
    await wait();
    assert.doesNotMatch(view.lastFrame() ?? "", /permission-tail-marker/);
    view.stdin.write("v");
    await wait();
    view.stdin.write("\x1b[6~\x1b[6~\x1b[6~\x1b[6~");
    await wait();
    assert.match(view.lastFrame() ?? "", /permission-tail-marker/);
  } finally {
    view.cleanup();
  }
});

it("MCP details claims only Escape and page scrolling", async () => {
  let closes = 0;
  const actions: unknown[] = [];
  const controller = new AbortController();
  const scrolls: number[] = [];
  function Harness() {
    useKeyboardHandler({
      exit: () => {}, abortRef: useRef(controller), copyResolvedText: async () => {},
      pasteImage: async () => false, getPermissionManager: () => ({ getMode: () => "plan" }) as never,
      historyRef: useRef([]), adjustThinkingLevel: () => {}, resolvePendingPermission: () => false,
      dispatch: (action) => actions.push(action), acMode: null,
      state: { busy: false, phase: "review", currentPlan: { id: "plan" } }, feedHeight: 10,
      handleAutocompleteKey: () => false, suppressInputEchoRef: useRef(false),
      pendingPermissionRef: useRef(false), mcpDetailsOpen: true,
      scrollMcpDetails: (delta) => scrolls.push(delta),
      onCloseMcpDetails: () => { closes++; },
    });
    return React.createElement(Text, null, "details");
  }
  const view = render(React.createElement(Harness));
  try {
    await wait();
    // The panel is passive: it must not swallow ordinary typing or plan
    // approval keys, but it also must not act on them.
    view.stdin.write("a");
    view.stdin.write("r");
    view.stdin.write("\x1b[5~");
    await wait();
    assert.equal(closes, 0);
    assert.deepEqual(actions, [], "plan shortcuts must not act while the details panel is open");
    assert.deepEqual(scrolls, [6]);
    view.stdin.write("\x1b");
    await wait();
    assert.equal(closes, 1);
    assert.equal(controller.signal.aborted, false);
    assert.deepEqual(actions, []);
  } finally { view.cleanup(); }
});
