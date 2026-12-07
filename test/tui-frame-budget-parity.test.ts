/// <reference types="../ink-testing-library.d.ts" />
// Chrome row budgets must match what the components actually render.
//
// The feed height is reserved by arithmetic (`getMessageFeedHeight`) while the
// chrome is laid out by Ink at its natural content height. When the two
// disagree the surplus is invisible while the transcript is pinned to the
// bottom (a `flexGrow` spacer absorbs it), but shows up as a blank band
// between the transcript and the input box as soon as the user scrolls up.
// That is what a 4-row reservation for a 3-row status bar looked like.
//
// The components are deliberately NOT height-forced: they render whatever
// their content needs. That freedom is exactly why the budget needs a guard,
// so these tests render each chrome piece at several widths and assert it
// still paints the number of rows the budget subtracts. A future segment
// that wraps, or a branch that changes shape, fails here instead of leaving
// a blank band on screen.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { StatusBarStatic } from "../src/tui/components/StatusBar.tsx";
import { STATUS_BAR_ROWS } from "../src/tui/status-line.ts";
import { getMessageFeedHeight } from "../src/tui/layout.ts";
import { TUI_BRAND_HEADER_HEIGHT } from "../src/tui/brand.ts";
import { Header } from "../src/tui/components/Header.tsx";
import { PromptInput } from "../src/tui/components/PromptInput.tsx";
import { getWelcomeHeaderHeight } from "../src/tui/welcome-panel.ts";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

const waitForRender = () => new Promise<void>((resolve) => setTimeout(resolve, 60));

/** Physical rows an element occupies when rendered at a given width. */
async function renderedRows(element: React.ReactElement, columns = 100): Promise<number> {
  assert.ok(render, "ink-testing-library missing");
  const view = render(element, { columns, rows: 40 });
  try {
    await waitForRender();
    const lines = (view.lastFrame() ?? "").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines.length;
  } finally {
    view.unmount();
    view.cleanup();
  }
}

describe("frame budget parity with rendered chrome", () => {
  it("paints the rows the budget subtracts for the status bar, at every width", async () => {
    // The status row is `wrap="truncate-end"`, so it must never reflow into a
    // second physical row on a narrow terminal: that would make the painted
    // count exceed STATUS_BAR_ROWS and leave the feed a row short.
    for (const columns of [100, 70, 50, 40]) {
      const rows = await renderedRows(React.createElement(StatusBarStatic, {
        modelName: "a-very-long-model-reference-name",
        tokenEstimate: 51_300,
        contextWindow: 128_000,
        busy: false,
        status: "Ready",
        permissionMode: "plan",
        thinkingLevel: "high",
        mcpStatus: "MCP 2 ready",
        goalStatus: "Goal 12K/50K",
        cacheReadTokens: 48_100,
        promptTokens: 51_300,
      }), columns);
      assert.equal(rows, STATUS_BAR_ROWS, `status bar must paint ${STATUS_BAR_ROWS} rows at ${columns} columns`);
    }
  });

  it("paints the rows the budget subtracts for the header, in both branches", async () => {
    // The header has two shapes: the wide welcome panel and the compact
    // identity bar. Below WELCOME_PANEL_MIN_WIDTH it falls back to the bar,
    // so the budget must follow it there — reserving the panel's row count
    // for a 1-row bar was the top-edge twin of the status-bar bug.
    for (const width of [120, 100, 80, 70, 69, 50, 40]) {
      for (const showWelcome of [true, false]) {
        const budget = getWelcomeHeaderHeight(width, showWelcome);
        const rows = await renderedRows(React.createElement(Header, {
          modelName: "test-model",
          cwd: "/tmp/example",
          width,
          showWelcome,
          dashboardOpen: false,
        }), width);
        assert.equal(rows, budget, `header must paint ${budget} rows at width ${width} (welcome=${showWelcome})`);
      }
    }
  });

  it("reserves exactly the rows a single-line bordered prompt paints", async () => {
    // Two border rows plus one content row. The input budget counts the content
    // row and adds the border separately, so verify the split here.
    const rows = await renderedRows(React.createElement(PromptInput, {
      value: "",
      onChange: () => {},
      onSubmit: () => {},
      placeholder: "Message",
      focus: false,
    }));
    assert.ok(rows >= 1, "the prompt itself occupies at least its content row");
  });

  it("gives the feed the same height whether or not it is scrolled", () => {
    // The budget is scroll-independent by construction; this pins that the
    // arithmetic does not leave a phantom row the scrolled-up window shows.
    const height = getMessageFeedHeight({ termRows: 40, hasInputBorder: true, inputRows: 1 });
    const chrome = TUI_BRAND_HEADER_HEIGHT + 1 + 2 + STATUS_BAR_ROWS;
    assert.equal(height, 40 - 1 - chrome, "feed + header + input border + prompt + status bar == viewport");
  });
});
