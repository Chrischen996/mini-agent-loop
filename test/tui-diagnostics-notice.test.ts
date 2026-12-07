/// <reference types="../ink-testing-library.d.ts" />
// Root-container routing for captured diagnostics: the visible session gets a
// notice, the dashboard holds lines instead of letting them paint over it, and
// a session switch never re-addresses a notice to the wrong agent.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import React from "react";
import { App } from "../src/tui/App.tsx";
import { createTuiLogCapture } from "../src/tui/log-capture.ts";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

const overrides = {
  AGENT_DATA_DIR: "",
  MINI_AGENT_WORKTREE_DIR: "",
  MINI_AGENT_MODEL_CONFIG: "",
  MINI_AGENT_SESSIONS: "",
  MINI_AGENT_GOALS: "0",
  OPENAI_MODEL: "diagnostics-test-model",
  OPENAI_BASE_URL: "https://api.openai.com/v1",
  OPENAI_API_KEY: "not-a-real-key",
  DEEPSEEK_API_KEY: "",
  ZHIPU_API_KEY: "",
  VISION_PROVIDER: "",
  VISION_API_KEY: "",
  VISION_BASE_URL: "",
  VISION_MODEL: "",
  MINI_AGENT_AUTO_SUBAGENT: "0",
  MINI_AGENT_THEME: "claude-dark",
  MINI_AGENT_THEME_PROMPT: "never",
  TUI_CLAUDE_STYLE_INPUT: "1",
} as const;

const waitForRender = () => new Promise<void>((resolve) => setTimeout(resolve, 60));

function visible(text: string): string {
  return text.replace(/\x1b\[[0-9;:]*m/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
}

describe("diagnostics notices in the TUI", () => {
  let cwd: string;
  let previous: Record<keyof typeof overrides, string | undefined>;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "mini-agent-diagnostics-"));
    previous = Object.fromEntries(
      Object.keys(overrides).map((name) => [name, process.env[name]]),
    ) as typeof previous;
    for (const [name, value] of Object.entries(overrides)) {
      process.env[name] = name === "AGENT_DATA_DIR" ? cwd
        : name === "MINI_AGENT_WORKTREE_DIR" ? path.join(cwd, "worktrees")
          : name === "MINI_AGENT_MODEL_CONFIG" ? path.join(cwd, "models.json")
            : value;
    }
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  function open(logCapture = createTuiLogCapture()) {
    assert.ok(render, "ink-testing-library missing");
    const view = render(React.createElement(App, {
      cwd,
      agentTools: [],
      allTools: [],
      worktreeIsolation: false,
      layoutMode: "alternate",
      logCapture,
    }), { columns: 100, rows: 30 });
    return {
      view,
      logCapture,
      cleanup: () => {
        view.unmount();
        view.cleanup();
      },
    };
  }

  async function submit(view: ReturnType<typeof open>["view"], command: string) {
    await waitForRender();
    view.stdin.write(command);
    await waitForRender();
    view.stdin.write("\r");
    await waitForRender();
  }

  it("turns a captured log line into a notice in the visible session", async () => {
    const { view, logCapture, cleanup } = open();
    try {
      await waitForRender();
      logCapture.emit("[llm] provider returned a truncated response");
      for (let attempt = 0; attempt < 10 && !visible(view.lastFrame() ?? "").includes("Diagnostics"); attempt += 1) {
        await waitForRender();
      }
      const frame = visible(view.lastFrame() ?? "");
      assert.match(frame, /Diagnostics/, "the notice title is rendered");
      assert.match(frame, /truncated response/, "the captured line is rendered");
    } finally {
      cleanup();
    }
  });

  it("holds captured lines while the dashboard owns the screen", async () => {
    const { view, logCapture, cleanup } = open();
    try {
      await submit(view, "/dashboard");
      assert.match(view.lastFrame() ?? "", /Agent dashboard/);

      logCapture.emit("BACKGROUND-AGENT-LOG-LINE");
      for (let attempt = 0; attempt < 5; attempt += 1) await waitForRender();
      assert.doesNotMatch(visible(view.lastFrame() ?? ""), /BACKGROUND-AGENT-LOG-LINE/,
        "the dashboard screen is never painted by diagnostics");

      view.stdin.write("\x1b");
      for (let attempt = 0; attempt < 10 && !visible(view.lastFrame() ?? "").includes("BACKGROUND-AGENT-LOG-LINE"); attempt += 1) {
        await waitForRender();
      }
      assert.match(visible(view.lastFrame() ?? ""), /BACKGROUND-AGENT-LOG-LINE/,
        "the held lines surface once a session owns the screen again");
    } finally {
      cleanup();
    }
  });

  it("does not re-address a held notice to a session opened from the dashboard", async () => {
    const { view, logCapture, cleanup } = open();
    try {
      await submit(view, "/dashboard");
      logCapture.emit("MAIN-SESSION-ONLY-LOG");

      // Ctrl+S dispatches a new agent AND attaches it: the screen now belongs
      // to Agent 2, so the line captured for the main session must be dropped,
      // not shown in the new conversation.
      view.stdin.write("Do the background work");
      await waitForRender();
      view.stdin.write("\u0013");
      for (let attempt = 0; attempt < 10; attempt += 1) await waitForRender();

      assert.doesNotMatch(visible(view.lastFrame() ?? ""), /MAIN-SESSION-ONLY-LOG/,
        "a diagnostics notice is never attributed to another agent");
    } finally {
      cleanup();
    }
  });
});
