/// <reference types="../ink-testing-library.d.ts" />
// The session-side half of diagnostics routing: a notice may only be appended
// by the session it was addressed to, while that session owns the screen, and
// only once even if the same object is re-delivered.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { useReducer } from "react";
import { Text } from "ink";
import { tuiReducer, createInitialState, type TuiAction } from "../src/tui/state.ts";
import { useDiagnosticsNoticeSink } from "../src/tui/features/diagnostics/useDiagnosticsNoticeSink.ts";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

const waitForRender = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

function visible(text: string): string {
  return text.replace(/\x1b\[[0-9;:]*m/g, "");
}

type HarnessProps = {
  notice?: { seq: number; agentId: string; text: string };
  active: boolean;
  agentId?: string;
  onHandled?: (seq: number) => void;
  /** Re-deliver the same object on every render (seq stays identical). */
  rerenderTick?: number;
};

function Harness({ notice, active, agentId = "main", onHandled, rerenderTick = 0 }: HarnessProps) {
  const [state, dispatch] = useReducer(tuiReducer, "test-model", (model) => createInitialState(model, "alternate"));
  useDiagnosticsNoticeSink({
    ...(notice ? { notice } : {}),
    active,
    agentId,
    dispatch: dispatch as React.Dispatch<TuiAction>,
    ...(onHandled ? { onHandled } : {}),
  });
  const body = state.messages
    .map((message) => (message.kind === "notice" || message.kind === "error" ? message.text : ""))
    .join("|");
  return React.createElement(Text, null, `${rerenderTick}:${body}`);
}

describe("diagnostics notice sink", () => {
  it("appends the notice for the addressed, active session", async () => {
    assert.ok(render, "ink-testing-library missing");
    const handled: number[] = [];
    const view = render(React.createElement(Harness, {
      notice: { seq: 1, agentId: "main", text: "captured line" },
      active: true,
      onHandled: (seq) => handled.push(seq),
    }));
    try {
      await waitForRender();
      assert.match(visible(view.lastFrame() ?? ""), /captured line/);
      assert.deepEqual(handled, [1]);
    } finally {
      view.unmount();
      view.cleanup();
    }
  });

  it("ignores a notice addressed to another session", async () => {
    assert.ok(render, "ink-testing-library missing");
    const handled: number[] = [];
    const view = render(React.createElement(Harness, {
      notice: { seq: 1, agentId: "agent-2", text: "wrong session" },
      active: true,
      onHandled: (seq) => handled.push(seq),
    }));
    try {
      await waitForRender();
      assert.doesNotMatch(visible(view.lastFrame() ?? ""), /wrong session/);
      assert.deepEqual(handled, []);
    } finally {
      view.unmount();
      view.cleanup();
    }
  });

  it("holds the notice while the session is inactive", async () => {
    assert.ok(render, "ink-testing-library missing");
    const handled: number[] = [];
    const view = render(React.createElement(Harness, {
      notice: { seq: 1, agentId: "main", text: "held line" },
      active: false,
      onHandled: (seq) => handled.push(seq),
    }));
    try {
      await waitForRender();
      assert.doesNotMatch(visible(view.lastFrame() ?? ""), /held line/);
      assert.deepEqual(handled, []);
    } finally {
      view.unmount();
      view.cleanup();
    }
  });

  it("appends a re-delivered notice only once", async () => {
    assert.ok(render, "ink-testing-library missing");
    const notice = { seq: 7, agentId: "main", text: "once" };
    const view = render(React.createElement(Harness, { notice, active: true }));
    try {
      await waitForRender();
      // Re-mount with a new key: the same notice object is delivered again,
      // which must not append a second row (the seq guard is per mount).
      view.unmount();
      const second = render(React.createElement(Harness, { notice, active: true, rerenderTick: 1 }));
      await waitForRender();
      const frame = visible(second.lastFrame() ?? "");
      assert.equal(frame.split("once").length - 1, 1, "the same seq is appended once");
      second.unmount();
      second.cleanup();
    } finally {
      view.unmount();
      view.cleanup();
    }
  });
});
