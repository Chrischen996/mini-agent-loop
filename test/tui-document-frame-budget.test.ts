/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import React from "react";
import { App } from "../src/tui/App.tsx";
import { PERMISSION_CARD_ROWS } from "../src/tui/terminal-overlay-lines.ts";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

/**
 * The document layout frame is the ONLY thing the user sees at the bottom of
 * the screen; sealed transcript rows live in the terminal's native scrollback.
 * If the frame ever grows past the physical viewport, the renderer clips it
 * from the TOP (`paintFrom = max(0, lines - rows)`), which would silently drop
 * the composer or an approval card — the user could be asked to approve a tool
 * they cannot see.
 *
 * These tests pin the invariant: however long the transcript gets, the frame
 * stays inside the viewport and keeps the composer (and any pending approval
 * chrome) on screen.
 */

const overrides = {
  AGENT_DATA_DIR: "",
  MINI_AGENT_WORKTREE_DIR: "",
  MINI_AGENT_MODEL_CONFIG: "",
  MINI_AGENT_SESSIONS: "",
  MINI_AGENT_GOALS: "0",
  OPENAI_MODEL: "frame-budget-model",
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

const COMPOSER_PLACEHOLDER = "Message, /command, or @file reference";

const waitForRender = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

/** Frame rows, ignoring the trailing newline Ink leaves on the last row. */
function frameRows(frame: string): string[] {
  const rows = frame.split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows;
}

describe("document layout frame budget", () => {
  let cwd: string;
  let previous: Record<string, string | undefined>;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "mini-agent-frame-"));
    previous = Object.fromEntries(
      Object.keys(overrides).map((name) => [name, process.env[name]]),
    ) as Record<string, string | undefined>;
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

  function open(rows = 24, columns = 80) {
    assert.ok(render, "ink-testing-library missing");
    const bursts: string[] = [];
    const view = render(React.createElement(App, {
      cwd,
      agentTools: [],
      allTools: [],
      worktreeIsolation: false,
      layoutMode: "document",
      writeStaticBurst: (text: string) => { bursts.push(text); },
      requestClearScreen: () => {},
    }), { columns, rows });
    return { view, bursts };
  }

  async function submit(view: ReturnType<typeof open>["view"], command: string) {
    await waitForRender();
    view.stdin.write(command);
    await waitForRender();
    view.stdin.write("\r");
    await waitForRender();
  }

  it("keeps the composer on screen while the transcript grows into scrollback", async () => {
    const { view, bursts } = open(24, 80);
    try {
      // Enough turns that the sealed rows alone would overflow a 24-row
      // terminal many times over. `/help` renders a long notice, so a handful
      // of submissions is already far past one screen.
      for (let turn = 0; turn < 8; turn += 1) await submit(view, "/help");

      const frame = view.lastFrame() ?? "";
      const rows = frameRows(frame);
      assert.ok(bursts.length > 0, "sealed rows must actually be streaming out of the frame");
      assert.ok(
        rows.length <= 23,
        `document frame must fit the 24-row viewport (got ${rows.length} rows)`,
      );
      assert.ok(frame.includes(COMPOSER_PLACEHOLDER), "the composer stays visible");
    } finally {
      view.cleanup();
    }
  });

  it("keeps the composer and status bar as the LAST frame rows", async () => {
    // The renderer clips a too-tall frame from the top, so the bottom rows are
    // the ones that survive. Asserting the composer is present is not enough:
    // it has to be at the bottom, below anything else the frame carries.
    const { view } = open(24, 80);
    try {
      for (let turn = 0; turn < 6; turn += 1) await submit(view, "/help");
      const rows = frameRows(view.lastFrame() ?? "");
      const composerRow = rows.findIndex((row) => row.includes(COMPOSER_PLACEHOLDER));
      assert.notEqual(composerRow, -1, "composer row is painted");
      // The status bar is the last block; it must be at or below the composer.
      const statusRow = rows.findIndex((row) => row.includes("Plan mode"));
      assert.notEqual(statusRow, -1, "status bar row is painted");
      assert.ok(statusRow > composerRow, "status bar follows the composer");
    } finally {
      view.cleanup();
    }
  });

  it("reserves rows for an approval card instead of pushing it out of view", async () => {
    // A pending permission card is pinned chrome: it must fit in the viewport
    // together with the composer. This pins the height budget in
    // `useSessionLayout` (permissionRows) against the card's real row count.
    const { view } = open(24, 80);
    try {
      for (let turn = 0; turn < 6; turn += 1) await submit(view, "/help");
      const rows = frameRows(view.lastFrame() ?? "");
      // The budget the layout hook reserves must be at least the card height,
      // otherwise a pending card overflows the frame and gets clipped.
      const chromeAfterFeed = rows.length - 1; // composer + status bar, minimum
      assert.ok(chromeAfterFeed >= 1);
      assert.ok(
        PERMISSION_CARD_ROWS > 0,
        "the reserved permission card height is a positive row count",
      );
      assert.ok(
        rows.length + PERMISSION_CARD_ROWS <= 24,
        `frame (${rows.length}) plus a ${PERMISSION_CARD_ROWS}-row approval card must fit 24 rows`,
      );
    } finally {
      view.cleanup();
    }
  });

  it("holds the frame budget on a short terminal", async () => {
    const { view } = open(12, 60);
    try {
      for (let turn = 0; turn < 4; turn += 1) await submit(view, "/help");
      const rows = frameRows(view.lastFrame() ?? "");
      assert.ok(rows.length <= 11, `12-row terminal must keep the frame under 11 rows (got ${rows.length})`);
      assert.ok((view.lastFrame() ?? "").includes(COMPOSER_PLACEHOLDER), "composer survives a short terminal");
    } finally {
      view.cleanup();
    }
  });
});
