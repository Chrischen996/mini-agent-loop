import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { thinkingRenderLines } from "../src/tui/thinking-lines.ts";
import { compactStreamingText } from "../src/tui/text-utils.ts";
import { todoPanelRenderLines } from "../src/tui/todo-lines.ts";
import { getTodoPanelRows } from "../src/tui/todo-format.ts";
import type { TodoItem } from "../src/todo.ts";

describe("TUI shared render lines", () => {
  it("bounds a long streaming reply to its newest lines", () => {
    const source = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");
    const visible = compactStreamingText(source, 4);
    assert.equal(visible.split("\n").length, 5);
    assert.match(visible, /^… 8 earlier lines\nline 9/);
    assert.match(visible, /line 12$/);
  });

  it("collapses streaming thinking to the header in summary mode", () => {
    const source = Array.from({ length: 20 }, (_, index) => `thought ${index + 1}`).join("\n");
    assert.deepEqual(thinkingRenderLines(source, { mode: "summary", isStreaming: true }), []);
  });

  it("keeps full streaming thinking available when explicitly expanded", () => {
    const source = Array.from({ length: 3 }, (_, index) => `thought ${index + 1}`).join("\n");
    assert.equal(thinkingRenderLines(source, { mode: "full", isStreaming: true }).length, 3);
  });

  it("collapses long thinking content without changing source text", () => {
    const source = Array.from({ length: 5 }, (_, index) => `line ${index + 1}`).join("\n");
    const lines = thinkingRenderLines(source, { mode: "summary" });
    assert.deepEqual(lines.slice(0, 3).map((line) => line.text), ["line 1", "line 2", "line 3"]);
    assert.equal(lines.at(-1)?.text, "··· 2 more lines");
    assert.equal(source.split("\n").length, 5);
  });

  it("builds Todo lines from the existing Todo snapshot", () => {
    const todos: TodoItem[] = [
      { id: "done", content: "Read files", activeForm: "Reading files", status: "completed", source: "model" },
      { id: "active", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" },
    ];
    const lines = todoPanelRenderLines({ todos });
    assert.match(lines[0]!.text, /1\/2 completed/);
    assert.equal(lines[1]!.text, "⟳ Running tests");
    assert.equal(lines[2]!.text, "✓ Read files");
    assert.equal(lines[2]!.strikethrough, true);
    assert.equal(lines.length, 3);
    // Ink's `SeparatorRow` is an empty fragment, so a group boundary paints no
    // row; a `todo-sep-*` line here would make the projection taller than the
    // panel and steal a row from the frame budget.
    assert.equal(lines.some((line) => line.key?.startsWith("todo-sep-")), false);

    const planLines = todoPanelRenderLines({ plan: {
      version: 2, id: "p", prompt: "p", rawMarkdown: "1. Read files", files: [], status: "approved",
      createdAt: "", updatedAt: "", cwd: "/tmp", steps: [{ index: 1, text: "Read files", status: "todo" }],
    } });
    assert.equal(planLines[1]!.text, "☐ 1. Read files");
  });

  it("paints exactly the rows `getTodoPanelRows` reserves", () => {
    const crossesGroups: TodoItem[] = [
      { id: "done", content: "Read files", activeForm: "Read files", status: "completed", source: "model" },
      { id: "active", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" },
      { id: "next", content: "Write docs", activeForm: "Write docs", status: "pending", source: "model" },
    ];
    const oneGroup: TodoItem[] = [
      { id: "a", content: "Read files", activeForm: "Read files", status: "pending", source: "model" },
      { id: "b", content: "Run tests", activeForm: "Run tests", status: "pending", source: "model" },
    ];
    const cases: Array<{ name: string; todos: TodoItem[]; viewMode: "compact" | "expanded"; rows: number }> = [
      { name: "compact", todos: crossesGroups, viewMode: "compact", rows: 1 },
      { name: "expanded, single group", todos: oneGroup, viewMode: "expanded", rows: 3 },
      { name: "expanded, multiple groups", todos: crossesGroups, viewMode: "expanded", rows: 4 },
    ];

    for (const testCase of cases) {
      const lines = todoPanelRenderLines({ todos: testCase.todos, viewMode: testCase.viewMode });
      const budget = getTodoPanelRows({ todos: testCase.todos }, testCase.viewMode);
      assert.equal(lines.length, testCase.rows, `${testCase.name}: projection height`);
      assert.equal(lines.length, budget, `${testCase.name}: projection must match the row budget`);
    }
  });
});
