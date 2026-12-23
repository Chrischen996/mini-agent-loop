import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noticeRenderLines, noticeTone, parseNoticeBody } from "../src/tui/notice-lines.ts";
import { messagePhysicalRows } from "../src/tui/message-rows.ts";
import { buildTerminalRenderLines } from "../src/tui/terminal-render-model.ts";
import { transcriptRows } from "../src/tui/transcript-lines.ts";
import { createInitialState, tuiReducer, type ChatMessage } from "../src/tui/state.ts";

const COMPLETION = "final-test-6: completed\nTask ID: bg_ad1bdc11d046464b6f13f5b48a82b50\nOutput:\n(no output)";

function plain(rows: Array<{ prefix?: string; text: string; indent?: number }>): string[] {
  return rows.map((row) => `${" ".repeat(row.indent ?? 0)}${row.prefix ?? ""}${row.text}`);
}

describe("notice card projection", () => {
  it("classifies success, failure, and informational titles", () => {
    assert.equal(noticeTone("Background task completed"), "success");
    assert.equal(noticeTone("Background sub-agent completed"), "success");
    assert.equal(noticeTone("Copied to clipboard"), "success");
    assert.equal(noticeTone("Background task failed"), "error");
    assert.equal(noticeTone("Model switch failed"), "error");
    assert.equal(noticeTone("Available commands"), "info");
    assert.equal(noticeTone(undefined), "info");
  });

  it("splits a task summary, metadata, and captured output", () => {
    const parts = parseNoticeBody(COMPLETION);
    assert.deepEqual(parts.map((part) => part.kind), ["summary", "meta", "output"]);
    assert.deepEqual(parts[0], { kind: "summary", text: "final-test-6 · completed" });
    assert.deepEqual(parts[1], { kind: "meta", label: "Task ID", value: "bg_ad1bdc11d046464b6f13f5b48a82b50" });
    assert.deepEqual(parts[2], { kind: "output", label: "Output", lines: ["(no output)"] });
  });

  it("hides a quiet completion with no output", () => {
    const rows = plain(noticeRenderLines("Background task completed", COMPLETION, { keyPrefix: "n" }));
    assert.deepEqual(rows, []);
  });

  it("keeps a compact exec row with a gutter when there is output to show", () => {
    const rows = plain(noticeRenderLines(
      "Background task completed",
      "final-test-7: completed\nTask ID: bg_471de035726740389825079350efbd51\nOutput:\nall tests passed",
      { keyPrefix: "n" },
    ));
    assert.deepEqual(rows, ["✓ Ran final-test-7", "  └ all tests passed"]);
  });

  it("marks a failed task red instead of reusing the success marker", () => {
    const lines = noticeRenderLines("Background task failed", "build: failed (exit 1)\nTask ID: bg_deadbeefcafe\nOutput:\nboom", { keyPrefix: "n" });
    assert.equal(lines[0]?.prefix, "✗ ");
    assert.equal(lines[0]?.tone, "error");
    assert.deepEqual(plain(lines), ["✗ Exited (status 1) build", "  └ boom"]);
  });

  it("keeps long-form notices on the plain layout", () => {
    const body = Array.from({ length: 12 }, (_, index) => `/cmd-${index}  description`).join("\n");
    const rows = plain(noticeRenderLines("Available commands", body, { keyPrefix: "n" }));
    assert.equal(rows[0], "• Available commands");
    assert.equal(rows[1], "  /cmd-0  description");
    assert.equal(rows.at(-1), "  /cmd-11  description");
  });

  it("caps captured output and reports the hidden line count", () => {
    const output = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n");
    const rows = plain(noticeRenderLines("Background task completed", `build: completed\nTask ID: bg_1234567890\nOutput:\n${output}`, { keyPrefix: "n" }));
    assert.equal(rows[0], "✓ Ran build");
    assert.ok(rows.includes("  └ line 17"));
    assert.ok(rows.includes("    line 19"));
    assert.ok(!rows.includes("    line 0"));
    assert.ok(rows.at(-1)?.endsWith("17 more lines"));
  });

  it("projects the same card text through Ink, ANSI, and scrollback", () => {
    const message: ChatMessage = { kind: "notice", title: "Background task completed", text: COMPLETION };
    const physical = messagePhysicalRows(message, 0, { width: 80, thinkingMode: "summary", expanded: false, focused: false })
      .map((row) => row.text);
    const ansi = plain(buildTerminalRenderLines(tuiReducer(createInitialState("test-model"), {
      type: "ADD_NOTICE",
      title: "Background task completed",
      text: COMPLETION,
    })).filter((line) => line.key.includes("message-0-notice")));
    const scrollback = transcriptRows({ messages: [message], width: 80, height: 100 }).map((row) => row.text);

    // The feed adds its own two-column padding, the headless frame a two-column
    // indent; strip both before comparing the card body.
    const trimmedPhysical = physical.filter((row) => row.trim() !== "").map((row) => row.trimEnd());
    const trimmedAnsi = ansi.map((row) => row.trimEnd());
    assert.deepEqual(trimmedAnsi, trimmedPhysical.map((row) => `  ${row}`));
    for (const row of ansi.map((row) => row.trim())) {
      assert.ok(scrollback.some((line) => line.trim() === row), `scrollback missing ${JSON.stringify(row)}`);
    }
  });
});
