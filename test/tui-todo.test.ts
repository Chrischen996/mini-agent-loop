import assert from "node:assert/strict";
import React from "react";
import { describe, it } from "node:test";
import { getTodoPanelRows, planToTodoItems, todoProgressMeter } from "../src/tui/todo-format.ts";
import { todoPanelRenderLines } from "../src/tui/todo-lines.ts";
import { createInitialState, tuiReducer } from "../src/tui/state.ts";
import { getMessageFeedHeight, getPickerLayout } from "../src/tui/layout.ts";
import type { TodoItem, TodoViewMode } from "../src/todo.ts";
import { TodoEditor } from "../src/tui/components/TodoEditor.tsx";
import { TodoPanelStatic } from "../src/tui/components/TodoPanel.tsx";
import { todoEditorRenderLines } from "../src/tui/terminal-overlay-lines.ts";
import { TUI_COLORS as C } from "../src/tui/theme.ts";
import { CLAUDE_SPINNER_FRAMES } from "../src/tui/loading.ts";
import { terminalStringWidth } from "../src/tui/terminal-width.ts";
import { confirmTodoEditor, createTodoEditorState, reduceTodoEditor } from "../src/tui/todo-editor.ts";

// The optional dependency mirrors the other Ink-backed tests: when the testing
// library is not installed the render-parity case is skipped instead of
// failing the whole file.
let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

describe("TUI todo state", () => {
  const editableTodos: TodoItem[] = [
    { id: "a", content: "First", activeForm: "First", status: "pending", source: "model" },
    { id: "b", content: "Running", activeForm: "Running", status: "in_progress", source: "model" },
  ];

  it("highlights the selected Todo across the full editor row", () => {
    const state = createTodoEditorState(editableTodos);
    const editor = TodoEditor({ state, onCancel: () => {}, onStateChange: () => {}, onConfirm: () => {}, width: 40 });
    const children = React.Children.toArray(editor.props.children).filter(React.isValidElement<{ children?: React.ReactNode; backgroundColor?: string; color?: string }>);
    const selected = children.find((child) => {
      const text = React.Children.toArray(child.props.children).filter((part): part is string => typeof part === "string").join("");
      return text.includes("First");
    });
    const unselected = children.find((child) => {
      const text = React.Children.toArray(child.props.children).filter((part): part is string => typeof part === "string").join("");
      return text.includes("Running");
    });
    const selectedText = selected
      ? React.Children.toArray(selected.props.children).filter((part): part is string => typeof part === "string").join("")
      : "";

    assert.ok(selected);
    assert.equal(selected.props.backgroundColor, C.selection);
    assert.equal(selected.props.color, C.assistant);
    assert.equal(terminalStringWidth(selectedText), 34);
    assert.ok(unselected);
    assert.equal(unselected.props.backgroundColor, undefined);

    const renderedLine = todoEditorRenderLines(state, 40).find((line) => line.key === "todo-editor-item-a");
    assert.ok(renderedLine);
    assert.equal(renderedLine.background, "selection");
  });

  it("cycles status exclusively and clamps selection after delete", () => {
    let editor = createTodoEditorState(editableTodos);
    editor = reduceTodoEditor(editor, { type: "MOVE", delta: 1 });
    editor = reduceTodoEditor(editor, { type: "CYCLE_STATUS" });
    assert.deepEqual(editor.todos.map((todo) => todo.status), ["pending", "completed"]);
    editor = reduceTodoEditor(editor, { type: "CYCLE_STATUS" });
    assert.deepEqual(editor.todos.map((todo) => todo.status), ["pending", "pending"]);
    editor = reduceTodoEditor(editor, { type: "CYCLE_STATUS" });
    assert.deepEqual(editor.todos.map((todo) => todo.status), ["pending", "in_progress"]);
    editor = reduceTodoEditor(editor, { type: "DELETE" });
    assert.equal(editor.selectedIndex, 0);
    assert.deepEqual(editor.todos, [editableTodos[0]]);
  });

  it("confirms add and edit drafts and cancels without changing the snapshot", () => {
    let editor = createTodoEditorState(editableTodos);
    editor = reduceTodoEditor(editor, { type: "BEGIN_ADD" });
    editor = reduceTodoEditor(editor, { type: "INPUT", value: "New item" });
    editor = reduceTodoEditor(editor, { type: "CONFIRM" });
    assert.equal(editor.mode, "select");
    assert.equal(editor.todos.at(-1)?.content, "New item");

    editor = reduceTodoEditor(editor, { type: "MOVE", delta: -2 });
    editor = reduceTodoEditor(editor, { type: "BEGIN_EDIT" });
    editor = reduceTodoEditor(editor, { type: "INPUT", value: "Changed" });
    editor = reduceTodoEditor(editor, { type: "CONFIRM" });
    assert.equal(editor.todos[0]?.content, "Changed");

    const beforeCancel = editor.todos;
    editor = reduceTodoEditor(editor, { type: "BEGIN_EDIT" });
    editor = reduceTodoEditor(editor, { type: "INPUT", value: "Discarded" });
    editor = reduceTodoEditor(editor, { type: "CANCEL" });
    assert.deepEqual(editor.todos, beforeCancel);
    assert.equal(editor.mode, "select");
  });

  it("keeps the old snapshot when a draft confirmation is invalid", () => {
    let editor = reduceTodoEditor(createTodoEditorState(editableTodos), { type: "BEGIN_ADD" });
    editor = reduceTodoEditor(editor, { type: "INPUT", value: "   " });
    const failed = reduceTodoEditor(editor, { type: "CONFIRM" });
    assert.deepEqual(failed.todos, editableTodos);
    assert.equal(failed.mode, "add");
    assert.match(failed.error ?? "", /non-empty/i);
  });

  it("confirms the current editor snapshot for select-mode Enter", () => {
    let editor = createTodoEditorState(editableTodos);
    editor = reduceTodoEditor(editor, { type: "DELETE" });
    const confirmed = confirmTodoEditor(editor);
    assert.deepEqual(confirmed.todos, [editableTodos[1]]);
    assert.equal(confirmed, editor);
  });

  it("replaces the independent todo snapshot with a revision guard", () => {
    const todos: TodoItem[] = [{ id: "a", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" as const }];
    const next = tuiReducer(createInitialState("model"), {
      type: "SET_TODO_ITEMS",
      todos,
      revision: 1,
    });

    assert.deepEqual(next.todoItems, todos);
  });

  it("uses the in-progress Todo as the loading tip, regardless of list order", () => {
    const next = tuiReducer(createInitialState("model"), {
      type: "LOOP_EVENT",
      event: {
        type: "todo_updated",
        revision: 1,
        todos: [
          { id: "later", content: "Review output", activeForm: "Reviewing output", status: "pending", source: "model" },
          { id: "active", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" },
        ],
      },
    });

    assert.equal(next.spinnerMessage, "▶ Running tests");
  });

  it("clears the loading tip when the active Todo completes or the run ends", () => {
    const activeTodo: TodoItem = {
      id: "active",
      content: "Run tests",
      activeForm: "Running tests",
      status: "in_progress",
      source: "model",
    };
    const state = tuiReducer(createInitialState("model"), {
      type: "SET_TODOS",
      todos: [activeTodo],
    });
    assert.equal(state.spinnerMessage, "▶ Running tests");

    const completed = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "todo_updated",
        revision: state.todoRevision + 1,
        todos: [{ ...activeTodo, status: "completed" }],
      },
    });
    assert.equal(completed.spinnerMessage, undefined);

    const finished = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "done", messages: [] },
    });
    assert.equal(finished.spinnerMessage, undefined);

    const failed = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "error", message: "request failed" },
    });
    assert.equal(failed.spinnerMessage, undefined);

    const nextTurn = tuiReducer(state, {
      type: "USER_MESSAGE",
      text: "Start a new request",
    });
    assert.equal(nextTurn.spinnerMessage, undefined);
  });

  it("ignores stale todo snapshots", () => {
    const state = tuiReducer(createInitialState("model"), {
      type: "SET_TODO_ITEMS",
      todos: [{ id: "a", content: "First", activeForm: "First", status: "pending", source: "model" as const }],
      revision: 5,
    });
    const stale = tuiReducer(state, {
      type: "SET_TODO_ITEMS",
      todos: [{ id: "b", content: "Stale", activeForm: "Stale", status: "completed", source: "model" as const }],
      revision: 2,
    });

    assert.equal(stale.todoItems?.[0].id, "a");
  });

  it("clears todos on reset while preserving global display settings", () => {
    const state = tuiReducer(createInitialState("model"), {
      type: "SET_TODO_ITEMS",
      todos: [{ id: "a", content: "Done", activeForm: "Done", status: "completed", source: "model" as const }],
      revision: 1,
    });
    const next = tuiReducer(state, { type: "RESET" });

    assert.deepEqual(next.todoItems, undefined);
    assert.equal(next.permissionMode, state.permissionMode);
    assert.equal(next.thinkingMode, state.thinkingMode);
  });

  it("keeps raw TodoWrite calls out of normal activity state", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "tool_start", call: { id: "todo-1", name: "TodoWrite", arguments: { todos: [] } } },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "todo-1", name: "TodoWrite", arguments: { todos: [] } },
        result: { content: "Todo list updated", isError: false },
      },
    });

    assert.deepEqual(state.messages, []);
    assert.deepEqual(state.steps, []);
    assert.deepEqual(state.toolCards, []);
    assert.equal(state.status, "Todos updated");
  });
});

describe("TodoPanel formatting", () => {
  it("uses the shared loading icon for an in-progress Todo", () => {
    const panel = TodoPanelStatic({ todos: [
      { id: "active", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" },
    ], now: 0 });
    const renderedText = (node: React.ReactNode): string => React.Children.toArray(node).map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return "";
      if (typeof child.type === "function") {
        const renderComponent = child.type as (props: Record<string, unknown>) => React.ReactNode;
        const rendered = renderComponent(child.props);
        return React.isValidElement<{ children?: React.ReactNode }>(rendered)
          ? renderedText(rendered.props.children)
          : "";
      }
      return renderedText(child.props.children);
    }).join("");

    assert.ok(panel);
    assert.ok(renderedText(panel).includes(CLAUDE_SPINNER_FRAMES[0]));
  });

  it("shows a compact progress meter without adding a panel row", () => {
    assert.equal(todoProgressMeter(2, 4), "▰▰▰▱▱▱");
    assert.equal(todoProgressMeter(0, 0), "······");
  });

  it("renders compact mode as one current-task progress row", () => {
    const lines = todoPanelRenderLines({ todos: [
      { id: "done", content: "Read config", activeForm: "Reading config", status: "completed", source: "model" as const },
      { id: "active", content: "Run tests", activeForm: "Running tests", status: "in_progress", source: "model" as const },
      { id: "next", content: "Review output", activeForm: "Reviewing output", status: "pending", source: "model" as const },
    ], viewMode: "compact" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.text, /1\/3 completed/);
    assert.match(lines[0]!.text, /Running tests/);
    assert.doesNotMatch(lines[0]!.text, /Read config/);
  });

  it("renders completed compact lists without a stale active task", () => {
    const lines = todoPanelRenderLines({ todos: [
      { id: "done", content: "Read config", activeForm: "Reading config", status: "completed", source: "model" as const },
    ], viewMode: "compact" });
    assert.match(lines[0]!.text, /All tasks completed/);
  });

  it("limits visible rows and reports overflow", () => {
    const todos: TodoItem[] = Array.from({ length: 10 }, (_, index) => ({
      id: String(index),
      content: `Task ${index}`,
      activeForm: `Tasking ${index}`,
      status: "pending" as const,
      source: "model" as const,
    }));
    assert.equal(getTodoPanelRows({ todos }), 10);
  });

  it("uses no rows when both sources are absent or hidden", () => {
    const one: TodoItem[] = [{ id: "x", content: "x", activeForm: "x", status: "pending", source: "model" }];
    assert.equal(getTodoPanelRows({}, "expanded"), 0);
    assert.equal(getTodoPanelRows({ todos: one }, "hidden"), 0);
    // Compact is a single `truncate-end` row in both renderers.
    assert.equal(getTodoPanelRows({ todos: one }, "compact"), 1);
  });

  it("reserves no rows for a plan that parses to zero steps", () => {
    // `TodoPanelStatic` returns null for an empty item list, so a header-shaped
    // reservation here would paint a blank band above the prompt.
    const emptyPlan = {
      version: 2 as const, id: "p", prompt: "prose", rawMarkdown: "no steps", files: [],
      status: "approved" as const, createdAt: "", updatedAt: "", cwd: "/tmp", steps: [],
    };
    assert.equal(getTodoPanelRows({ plan: emptyPlan }), 0);
    assert.equal(getTodoPanelRows({ plan: emptyPlan }, "compact"), 0);
    assert.deepEqual(todoPanelRenderLines({ plan: emptyPlan }), []);
    assert.deepEqual(todoPanelRenderLines({ todos: [], viewMode: "compact" }), []);
  });

  it("derives items from a plan document", () => {
    const plan = {
      id: "plan-1",
      title: "Plan",
      status: "approved" as const,
      steps: [
        { index: 1, text: "Step one", status: "done" as const },
        { index: 2, text: "Step two", status: "doing" as const },
      ],
    };
    const items = planToTodoItems(plan as any);
    assert.equal(items.length, 2);
    assert.equal(items[0].status, "completed");
    assert.equal(items[1].status, "in_progress");
  });

  it("reserves todo rows from the message feed", () => {
    const base = getMessageFeedHeight({ termRows: 24 });
    const withTodos = getMessageFeedHeight({ termRows: 24, todoRows: 4 });
    assert.equal(base - withTodos, 4);
  });

  it("reserves border rows from the message feed when the input container is enabled", () => {
    const base = getMessageFeedHeight({ termRows: 24 });
    const withBorder = getMessageFeedHeight({ termRows: 24, hasInputBorder: true });
    assert.equal(base - withBorder, 2);
  });

  it("reserves todo rows when sizing autocomplete pickers", () => {
    const withoutTodos = getPickerLayout({ termRows: 20, requestedItems: 12, extraRows: 3 });
    const withTodos = getPickerLayout({ termRows: 20, requestedItems: 12, todoRows: 4, extraRows: 3 });
    assert.ok(withTodos.itemRows < withoutTodos.itemRows);
  });

  it("shows skipped count in header when skipped items exist", () => {
    const lines = todoPanelRenderLines({
      todos: [
        { id: "a", content: "Done", activeForm: "Done", status: "completed", source: "model" as const },
        { id: "b", content: "Skip me", activeForm: "Skip me", status: "skipped", source: "model" as const },
        { id: "c", content: "Pending", activeForm: "Pending", status: "pending", source: "model" as const },
      ],
      viewMode: "expanded",
    });
    const header = lines.find((l) => l.key === "todo-header");
    assert.ok(header, "header line should exist");
    assert.match(header!.text, /1 skipped/);
  });

  it("shows activeForm (not content) for in_progress items when they differ", () => {
    const lines = todoPanelRenderLines({
      todos: [
        { id: "a", content: "Run tests", activeForm: "Running all test suites", status: "in_progress", source: "model" as const },
      ],
      viewMode: "expanded",
    });
    const itemLine = lines.find((l) => l.key === "todo-a");
    assert.ok(itemLine, "item line should exist");
    assert.match(itemLine!.text, /Running all test suites/);
    assert.doesNotMatch(itemLine!.text, /Run tests/);
  });

  it("compact mode header contains ▸ indicator", () => {
    const lines = todoPanelRenderLines({
      todos: [
        { id: "a", content: "Task", activeForm: "Doing task", status: "in_progress", source: "model" as const },
      ],
      viewMode: "compact",
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.text, /▸/);
  });

  it("expanded mode header contains ▾ indicator", () => {
    const lines = todoPanelRenderLines({
      todos: [
        { id: "a", content: "Task", activeForm: "Task", status: "pending", source: "model" as const },
      ],
      viewMode: "expanded",
    });
    const header = lines.find((l) => l.key === "todo-header");
    assert.ok(header, "header line should exist");
    assert.match(header!.text, /▾/);
  });

  it("orders expanded groups without painting separator rows", () => {
    const lines = todoPanelRenderLines({
      todos: [
        { id: "a", content: "Done", activeForm: "Done", status: "completed", source: "model" as const },
        { id: "b", content: "Active", activeForm: "Being active", status: "in_progress", source: "model" as const },
        { id: "c", content: "Next", activeForm: "Next", status: "pending", source: "model" as const },
      ],
      viewMode: "expanded",
    });
    // Ink's `SeparatorRow` is an empty fragment, so the group boundaries own no
    // rows there; the headless projection must agree or the frame budget drifts.
    const sepLines = lines.filter((l) => l.key?.startsWith("todo-sep-"));
    assert.equal(sepLines.length, 0);
    const activeIdx = lines.findIndex((l) => l.key === "todo-b");
    const pendingIdx = lines.findIndex((l) => l.key === "todo-c");
    const doneIdx = lines.findIndex((l) => l.key === "todo-a");
    assert.ok(activeIdx < pendingIdx, "in_progress before pending");
    assert.ok(pendingIdx < doneIdx, "pending before done");
    // Groups follow each other directly: no blank row stands in for a boundary
    // the Ink panel never paints.
    assert.deepEqual(lines.map((l) => l.key), ["todo-header", "todo-b", "todo-c", "todo-a"]);
  });

  it("keeps every height budget equal to the rows the panel actually paints", async () => {
    // `useSessionLayout` subtracts `getTodoPanelRows` from the feed height
    // while Ink lays the panel out at its natural content height. When the two
    // drift apart, the surplus turns into a blank band above the prompt — that
    // is exactly what a hard-coded `2` for a one-row compact panel looked like.
    assert.ok(render, "ink-testing-library missing");
    // Contextually typed so the object literals keep `TodoStatus` instead of
    // widening to `string` through the array-literal union.
    const cases: Array<{ name: string; viewMode: TodoViewMode; todos: TodoItem[] }> = [
      { name: "compact with an active step", viewMode: "compact" as const, todos: [
        { id: "a", content: "Read config", activeForm: "Reading config", status: "in_progress", source: "model" as const },
      ] },
      { name: "compact with no active step", viewMode: "compact" as const, todos: [
        { id: "b", content: "Read config", activeForm: "Reading config", status: "pending", source: "model" as const },
      ] },
      { name: "expanded with one step", viewMode: "expanded" as const, todos: [
        { id: "c", content: "Task", activeForm: "Task", status: "pending", source: "model" as const },
      ] },
      { name: "expanded across status groups", viewMode: "expanded" as const, todos: [
        { id: "d", content: "Done", activeForm: "Done", status: "completed", source: "model" as const },
        { id: "e", content: "Active", activeForm: "Active", status: "in_progress", source: "model" as const },
        { id: "f", content: "Next", activeForm: "Next", status: "pending", source: "model" as const },
      ] },
      { name: "expanded past the visible cap", viewMode: "expanded" as const, todos: Array.from({ length: 9 }, (_, index) => ({
        id: `g${index}`, content: `Task ${index}`, activeForm: `Task ${index}`, status: "pending" as const, source: "model" as const,
      })) },
      { name: "no items", viewMode: "expanded" as const, todos: [] as TodoItem[] },
    ];

    for (const testCase of cases) {
      const budget = getTodoPanelRows({ todos: testCase.todos }, testCase.viewMode);
      const view = render(React.createElement(TodoPanelStatic, {
        todos: testCase.todos, viewMode: testCase.viewMode, width: 100, now: 0,
      }));
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        const lines = (view.lastFrame() ?? "").split("\n");
        if (lines.at(-1) === "") lines.pop();
        assert.equal(lines.length, budget, `${testCase.name}: budget must equal painted rows`);
      } finally {
        view.unmount();
        view.cleanup();
      }
    }
  });
});
