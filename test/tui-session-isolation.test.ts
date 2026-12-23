/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import React from "react";
import { App } from "../src/tui/App.tsx";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

/**
 * Session isolation on the SHARED terminal.
 *
 * Flow layouts (document / inline) print finished transcript rows straight into
 * the terminal through `writeStaticBurst` — one screen shared by every mounted
 * session. These tests pin the two invariants that keep conversations apart:
 *
 * 1. only the ACTIVE session may write (a background agent streaming while you
 *    read another conversation must not interleave its rows);
 * 2. the session that owns a freshly cleared screen reprints its OWN rows and
 *    names itself in the identity line, so returning from the dashboard can
 *    never show the previous agent's transcript.
 */

const overrides = {
  AGENT_DATA_DIR: "",
  MINI_AGENT_WORKTREE_DIR: "",
  MINI_AGENT_MODEL_CONFIG: "",
  MINI_AGENT_SESSIONS: "",
  MINI_AGENT_GOALS: "0",
  OPENAI_MODEL: "isolation-test-model",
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

/** Strip SGR/OSC styling so assertions compare visible text. */
function visible(text: string): string {
  return text.replace(/\x1b\[[0-9;:]*m/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
}

const waitForRender = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

describe("session isolation on the shared terminal", () => {
  let cwd: string;
  let previous: Record<keyof typeof overrides, string | undefined>;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "mini-agent-isolation-"));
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

  function openDocument(bursts: string[], clearCalls: Array<{ repaint?: boolean } | undefined> = []) {
    assert.ok(render, "ink-testing-library missing");
    return render(React.createElement(App, {
      cwd,
      agentTools: [],
      allTools: [],
      worktreeIsolation: false,
      layoutMode: "document",
      writeStaticBurst: (text: string) => { bursts.push(text); },
      requestClearScreen: (options) => { clearCalls.push(options); },
    }), { columns: 100, rows: 30 });
  }

  async function submit(view: ReturnType<typeof openDocument>, command: string) {
    await waitForRender();
    view.stdin.write(command);
    await waitForRender();
    view.stdin.write("\r");
    await waitForRender();
  }

  it("writes the owning session's name into the streamed identity line", async () => {
    const bursts: string[] = [];
    const view = openDocument(bursts);
    try {
      await submit(view, "/help");
      for (let attempt = 0; attempt < 10 && bursts.length === 0; attempt += 1) await waitForRender();
      const stream = visible(bursts.join(""));
      assert.match(stream, /mini-agent/, "the identity line is streamed");
      assert.match(stream, /Main agent/, "the identity line names the owning session");
    } finally {
      view.cleanup();
    }
  });

  it("does not let a background session print while another one owns the screen", async () => {
    const originalFetch = globalThis.fetch;
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = (() => new Promise<Response>((resolve) => { pending.push(resolve); })) as typeof fetch;
    const complete = (text: string) => new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });

    const bursts: string[] = [];
    const view = openDocument(bursts);
    try {
      // Dispatch a background agent from the dashboard; it stays mounted but
      // inactive, then completes while the dashboard still owns the screen.
      await submit(view, "/dashboard");
      view.stdin.write("BACKGROUND AGENT TASK");
      await waitForRender();
      view.stdin.write("\r");
      for (let attempt = 0; attempt < 20 && pending.length === 0; attempt += 1) await waitForRender();
      assert.equal(pending.length, 1, "the dispatched agent reached the provider");

      bursts.length = 0;
      pending[0]?.(complete("BACKGROUND ONLY ANSWER"));
      for (let attempt = 0; attempt < 10; attempt += 1) await waitForRender();

      const streamed = visible(bursts.join(""));
      assert.doesNotMatch(streamed, /BACKGROUND ONLY ANSWER/, "an inactive session never writes to the shared screen");
      assert.doesNotMatch(streamed, /BACKGROUND AGENT TASK/, "an inactive session never writes its prompt either");
    } finally {
      for (const resolve of pending) resolve(complete("cleanup"));
      view.cleanup();
      globalThis.fetch = originalFetch;
    }
  });

  it("reprints its own rows after the dashboard window closes", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "MAIN SESSION ANSWER" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;

    const bursts: string[] = [];
    const clearCalls: Array<{ repaint?: boolean } | undefined> = [];
    const view = openDocument(bursts, clearCalls);
    try {
      await submit(view, "ask the main agent something");
      for (let attempt = 0; attempt < 20 && !visible(bursts.join("")).includes("MAIN SESSION ANSWER"); attempt += 1) {
        await waitForRender();
      }
      assert.match(visible(bursts.join("")), /MAIN SESSION ANSWER/);

      // Open then close the dashboard window: the screen is cleared without
      // restoring the outgoing frame, and the session reprints its own rows.
      bursts.length = 0;
      await submit(view, "/dashboard");
      assert.deepEqual(clearCalls.at(-1), { repaint: false }, "the dashboard takes the screen without the session's frame");
      view.stdin.write("\x1b");
      await waitForRender();
      for (let attempt = 0; attempt < 10 && bursts.length === 0; attempt += 1) await waitForRender();

      const reprinted = visible(bursts.join(""));
      assert.match(reprinted, /MAIN SESSION ANSWER/, "the returning session reprints its own transcript");
      assert.match(reprinted, /Main agent/, "the reprinted identity line names the owning session");
    } finally {
      view.cleanup();
      globalThis.fetch = originalFetch;
    }
  });
});
