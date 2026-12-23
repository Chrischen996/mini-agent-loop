import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createInitialState,
  tuiReducer,
} from "../src/tui/state.ts";
import { createPlanDocument } from "../src/plan/document.ts";
import { nextTodoRevision, type TodoItem } from "../src/todo.ts";

describe("TUI sidebar state", () => {
  it("stores the file-backed plan used by the Todo panel", () => {
    const plan = createPlanDocument({
      prompt: "task",
      rawMarkdown: "1. Read src/a.ts\n2. Write src/a.ts",
      cwd: "/tmp",
    });
    let state = createInitialState("test-model");

    state = tuiReducer(state, { type: "SET_TODO_PLAN", plan });
    assert.equal(state.todoPlan?.id, plan.id);

    // `/clear` starts a fresh conversation, so the previous plan must not keep
    // backing the panel; only the display preference survives the reset.
    state = tuiReducer(state, { type: "RESET" });
    assert.equal(state.todoPlan, undefined);

    state = tuiReducer(state, { type: "SET_TODO_PLAN", plan });
    assert.equal(state.todoPlan?.id, plan.id);

    state = tuiReducer(state, { type: "SET_TODO_PLAN", plan: undefined });
    assert.equal(state.todoPlan, undefined);
  });

  it("refreshes the plan without dropping the live TodoWrite checklist", () => {
    const plan = createPlanDocument({
      prompt: "task",
      rawMarkdown: "1. Read src/a.ts",
      cwd: "/tmp",
    });
    const todos: TodoItem[] = [{
      id: "todo-1",
      content: "Read files",
      activeForm: "Reading files",
      status: "in_progress",
      source: "model",
    }];
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "SET_TODO_ITEMS", todos, revision: nextTodoRevision() });
    const revisionBefore = state.todoRevision;

    // `/plan-show` and `/plan-approve` only re-read the same document; the
    // running checklist and its revision guard must survive that.
    state = tuiReducer(state, { type: "REFRESH_TODO_PLAN", plan });

    assert.equal(state.todoPlan?.id, plan.id);
    assert.equal(state.todoItems?.[0]?.content, "Read files");
    assert.equal(state.todoRevision, revisionBefore, "a refresh must not advance the guard");

    // Replace semantics still clear the checklist for a genuinely new plan.
    state = tuiReducer(state, { type: "SET_TODO_PLAN", plan });
    assert.equal(state.todoItems, undefined);
    assert.ok(state.todoRevision > revisionBefore);
  });

  it("stores TodoWrite updates and ignores older revisions", () => {
    const todos: TodoItem[] = [{
      id: "todo-1",
      content: "Implement task",
      activeForm: "Implementing task",
      status: "in_progress",
      source: "model",
    }];
    let state = createInitialState("test-model");
    const firstRevision = nextTodoRevision();
    state = tuiReducer(state, { type: "SET_TODO_ITEMS", todos, revision: firstRevision });
    assert.equal(state.todoItems?.[0]?.status, "in_progress");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "todo_updated", todos: [{ ...todos[0]!, status: "completed" }], revision: firstRevision - 1 },
    });
    assert.equal(state.todoItems?.[0]?.status, "in_progress");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "todo_updated", todos: [{ ...todos[0]!, status: "completed" }], revision: nextTodoRevision() },
    });
    assert.equal(state.todoItems?.[0]?.status, "completed");
  });

  it("accepts the first TodoWrite update after a plan revision", () => {
    const plan = createPlanDocument({
      prompt: "task",
      rawMarkdown: "1. Read src/a.ts",
      cwd: "/tmp",
    });
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "SET_TODO_PLAN", plan });
    const todos: TodoItem[] = [{
      id: "todo-1",
      content: "Read files",
      activeForm: "Reading files",
      status: "in_progress",
      source: "model",
    }];

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "todo_updated", todos, revision: nextTodoRevision() },
    });

    assert.equal(state.todoItems?.[0]?.content, "Read files");
  });

  it("tracks, deduplicates, sends, and clears image attachments", () => {
    const image = { path: "/tmp/screenshot.png", mimeType: "image/png", size: 42 };
    let state = createInitialState("test-model");

    state = tuiReducer(state, { type: "ADD_PENDING_IMAGE", image });
    state = tuiReducer(state, { type: "ADD_PENDING_IMAGE", image });
    assert.deepEqual(state.pendingImages, [image]);
    assert.match(state.status, /screenshot\.png/);

    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Analyze this", images: [image] });
    assert.deepEqual(state.messages[0], { kind: "user", text: "Analyze this", images: [image] });

    state = tuiReducer(state, { type: "CLEAR_PENDING_IMAGES" });
    assert.deepEqual(state.pendingImages, []);
  });

  it("surfaces attachment errors without marking a running turn as finished", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Keep working" });
    state = tuiReducer(state, { type: "ATTACHMENT_ERROR", message: "Clipboard has no image" });

    assert.equal(state.busy, true);
    assert.equal(state.status, "Unable to attach image");
    assert.deepEqual(state.messages.at(-1), { kind: "error", text: "Clipboard has no image" });
  });

  it("applies a coalesced assistant_deltas event in a single update", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Hello" });

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_deltas", reasoning: "think1", answer: "say1" },
    });
    assert.equal(state.streamingReasoning, "think1");
    assert.equal(state.streamingText, "say1");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_deltas", answer: "say2" },
    });
    assert.equal(state.streamingReasoning, "think1");
    assert.equal(state.streamingText, "say1say2");
    assert.equal(typeof state.lastStreamAt, "number");
    assert.equal(state.status, "Responding…");
  });

  it("tracks the completed task root and accumulates assistant usage", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Review the workspace" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "part one" },
        usage: { promptTokens: 100, inputTokens: 100, completionTokens: 50, totalTokens: 150 },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "part two" },
        usage: { promptTokens: 200, inputTokens: 200, completionTokens: 50, totalTokens: 250 },
      },
    });
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "done", messages: [] } });

    assert.equal(state.taskTitle, "Review the workspace");
    assert.equal(state.taskStatus, "completed");
    assert.equal(state.taskTokens, 400);
    assert.ok((state.taskDurationMs ?? -1) >= 0);
  });

  it("does not turn a cancelled task back into completed on a late done event", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Stop this task" });
    state = tuiReducer(state, { type: "CANCEL_GENERATION" });
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "done", messages: [] } });

    assert.equal(state.taskStatus, "cancelled");
  });

  it("keeps a bounded streaming preview while preserving the full assistant text", () => {
    let state = createInitialState("test-model");
    const first = "a".repeat(12_000);
    const second = "b".repeat(12_000);
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "assistant_delta", kind: "answer", text: first } });
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "assistant_delta", kind: "answer", text: second } });
    assert.ok(state.streamingText.length <= 16_000);
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "" } },
    });
    const assistant = state.messages.at(-1);
    assert.equal(assistant?.kind, "assistant");
    if (assistant?.kind === "assistant") assert.equal(assistant.text, first + second);
    assert.deepEqual(state.streamingTextParts, []);
  });

  it("records context compaction events for the context notice", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "context_compacted", beforeTokens: 12_000, afterTokens: 4_000, reason: "token budget" },
    });
    assert.equal(state.contextTokens, 4_000);
    assert.deepEqual(state.contextCompactions, [{ before: 12_000, after: 4_000, reason: "token budget", turn: 1 }]);
  });

  it("ignores high-frequency subagent answer deltas in the transcript", () => {
    const state = createInitialState("test-model");
    const card = {
      kind: "subagent_call" as const,
      id: "sub-1",
      task: "inspect",
      depth: 0,
      status: "running" as const,
      innerEvents: [],
      toolCallCount: 0,
      startedAt: 0,
      expanded: false,
    };
    state.messages = [card];
    state.subagentIndexById = { "sub-1": 0 };
    const next = tuiReducer(state, {
      type: "SUBAGENT_EVENT",
      event: {
        type: "subagent_event",
        id: "sub-1",
        depth: 0,
        inner: { type: "assistant_delta", kind: "answer", text: "token" },
      },
    });
    assert.equal(next, state);
    assert.equal(next.messages[0], card);
  });

  it("bounds retained subagent progress events and uses the lifecycle index", () => {
    let state = createInitialState("test-model");
    const card = {
      kind: "subagent_call" as const,
      id: "sub-1",
      task: "inspect",
      depth: 0,
      status: "running" as const,
      innerEvents: [],
      toolCallCount: 0,
      startedAt: 0,
      expanded: false,
    };
    state.messages = Array.from({ length: 500 }, (_, index) => ({ kind: "notice" as const, text: `history-${index}` }));
    state.messages.push(card);
    state.subagentIndexById = { "sub-1": state.messages.length - 1 };
    const messagesReference = state.messages;
    for (let index = 0; index < 150; index++) {
      state = tuiReducer(state, {
        type: "SUBAGENT_EVENT",
        event: {
          type: "subagent_event",
          id: "sub-1",
          depth: 0,
          inner: { type: "tool_start", call: { id: `tool-${index}`, name: "read", arguments: { path: "x" } } },
        },
      });
    }
    assert.equal(state.messages, messagesReference, "subagent lifecycle updates must not copy the transcript array");
    const updated = state.messages.at(-1);
    assert.equal(updated?.kind, "subagent_call");
    if (updated?.kind === "subagent_call") {
      assert.equal(updated.innerEvents.length, 100);
      assert.equal(updated.innerEvents[0]?.label, "▶ read");
    }
  });

  it("tracks the goal, workflow step, file path, and tool card", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Inspect the workspace" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_start",
        call: { id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
      },
    });

    assert.equal(state.goal, "Inspect the workspace");
    assert.deepEqual(state.touchedFiles, ["src/index.ts"]);
    assert.equal(state.steps[0]?.status, "running");
    assert.equal(state.toolCards[0]?.status, "running");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
        result: { content: "export const answer = 42;", isError: false },
      },
    });

    assert.equal(state.steps[0]?.status, "done");
    assert.equal(state.toolCards[0]?.status, "done");
    assert.equal(state.toolCards[0]?.preview, "export const answer = 42;");
    assert.ok((state.toolCards[0]?.durationMs ?? -1) >= 0);
  });

  it("tracks active tool lookups without copying the transcript on tool_end", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Inspect the workspace" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_start",
        call: { id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
      },
    });
    assert.equal(state.activeToolId, "call-1");
    const messagesReference = state.messages;

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
        result: { content: "export const answer = 42;", isError: false },
      },
    });

    assert.equal(state.activeToolId, undefined, "finished tool must clear the active pointer");
    assert.equal(state.messages, messagesReference, "tool completion must not copy the transcript array");
    const tool = state.messages.at(-1);
    assert.equal(tool?.kind, "tool_call");
    if (tool?.kind === "tool_call") {
      assert.equal(tool.status, "done");
      assert.equal(tool.result, "export const answer = 42;");
    }
  });

  it("finishes validate_workspace and clears the active tool for the activity row", () => {
    let state = createInitialState("test-model");
    const call = { id: "validate-1", name: "validate_workspace", arguments: {} };
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "tool_start", call },
    });
    assert.equal(state.activeToolId, "validate-1");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call,
        result: { content: "Validation: PASS", isError: false },
      },
    });

    assert.equal(state.toolById["validate-1"]?.status, "done");
    assert.equal(state.toolCards[0]?.status, "done");
    assert.equal(state.steps[0]?.status, "done");
    assert.equal(state.activeToolId, undefined, "the activity row must stop showing the finished tool");
    assert.equal(state.status, "Post-edit verification passed");
  });

  it("clears sidebar state when the conversation is reset", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Do work" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "tool_start", call: { id: "call-1", name: "bash", arguments: { command: "pwd" } } },
    });
    state = tuiReducer(state, { type: "RESET" });
    assert.equal(state.goal, "");
    assert.deepEqual(state.steps, []);
    assert.deepEqual(state.touchedFiles, []);
    assert.deepEqual(state.toolCards, []);
  });

  it("cycles permission mode with TOGGLE_PERMISSION_MODE", () => {
    let state = createInitialState("test-model");
    // Default is plan; the interactive TUI cycles plan -> ask -> bypass.
    assert.equal(state.permissionMode, "plan");

    state = tuiReducer(state, { type: "TOGGLE_PERMISSION_MODE" });
    assert.equal(state.permissionMode, "ask");
    assert.equal(state.status, "Ready");

    state = tuiReducer(state, { type: "TOGGLE_PERMISSION_MODE" });
    assert.equal(state.permissionMode, "bypass");
    assert.equal(state.status, "Ready");

    // bypass -> plan
    state = tuiReducer(state, { type: "TOGGLE_PERMISSION_MODE" });
    assert.equal(state.permissionMode, "plan");
    assert.equal(state.status, "Ready");

    state = tuiReducer(state, { type: "SET_STATUS", status: "Permission mode: Bypass permissions" });
    state = tuiReducer(state, { type: "SET_PERMISSION_MODE", mode: "bypass" });
    assert.equal(state.permissionMode, "bypass");
    assert.equal(state.status, "Ready");
  });

  it("preserves permission mode on RESET", () => {
    let state = createInitialState("test-model");
    // plan -> ask -> bypass
    state = tuiReducer(state, { type: "TOGGLE_PERMISSION_MODE" });
    state = tuiReducer(state, { type: "TOGGLE_PERMISSION_MODE" });
    assert.equal(state.permissionMode, "bypass");

    state = tuiReducer(state, { type: "RESET" });
    // Reset preserves permission mode
    assert.equal(state.permissionMode, "bypass");
  });

  it("tracks and clears pending permission requests", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "permission_required",
        request: {
          id: "perm-1",
          sessionId: "tui_session",
          tool: "write",
          arguments: { path: "src/app.tsx" },
          risk: "high",
        },
      },
    });

    assert.deepEqual(state.pendingPermission, {
      requestId: "perm-1",
      sessionId: "tui_session",
      tool: "write",
      arguments: { path: "src/app.tsx" },
      risk: "high",
    });
    assert.match(state.status, /Waiting for permission: write \(high\).*A allow.*D deny/);

    state = tuiReducer(state, { type: "CLEAR_PENDING_PERMISSION" });
    assert.equal(state.pendingPermission, undefined);
    assert.equal(state.status, "Running write…");
  });

  it("resets busy state when an error occurs", () => {
    let state = createInitialState("test-model");
    // Start a turn (sets busy to true)
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Do work" });
    assert.equal(state.busy, true);

    // Simulate an error event
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "error", message: "API key missing" },
    });

    // After error, busy should be reset to false so input is enabled again
    assert.equal(state.busy, false);
    assert.equal(state.status, "Request failed");
    assert.equal(state.messages[state.messages.length - 1]?.kind, "error");
  });

  it("pauses at an explicit turn limit until the user continues", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Continue the task" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "max_turns", maxTurns: 30, messages: [] },
    });

    assert.equal(state.busy, false);
    assert.equal(state.taskStatus, "paused");
    const notice = state.messages.at(-1);
    assert.equal(notice?.kind, "notice");
    assert.match(notice?.kind === "notice" ? notice.text : "", /Run stopped by its safety cap\..*\n.*\/continue/);

    state = tuiReducer(state, { type: "CONTINUE_TURN" });
    assert.equal(state.taskTitle, "Continue the task");

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "next run" },
    });
    assert.equal(state.busy, true);
    assert.equal(state.streamingReasoning, "next run");
  });

  it("clears streamed output at a reasoning-only retry boundary", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Answer this" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "stale reasoning" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "attempt_reset", reason: "reasoning_only", attempt: 1 },
    });

    assert.equal(state.streamingText, "");
    assert.equal(state.streamingReasoning, "");
    assert.equal(state.streamRetryCommittedText, undefined);
    assert.equal(state.status, "Incomplete reasoning, retrying (1)…");
    assert.equal(state.busy, true);
  });

  it("preserves the committed answer prefix for document-stream retries", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Answer this" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "committed prefix\nopen tail" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "attempt_reset", reason: "stream_truncated", attempt: 1 },
    });

    assert.equal(state.streamingText, "");
    assert.equal(state.streamingReasoning, "");
    assert.equal(state.streamRetryCommittedText, "committed prefix\n");
    assert.equal(state.busy, true);

    state = tuiReducer(state, { type: "CLEAR_STREAM_RETRY_BASELINE" });
    assert.equal(state.streamRetryCommittedText, undefined);
  });

  it("clears transient output and shows timeout retry status", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Answer this" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "committed prefix\nopen tail" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "retry_attempt",
        errorType: "timeout",
        attempt: 1,
        maxRetries: 1,
        delayMs: 0,
        errorMessage: "LLM request timed out",
      },
    });

    assert.equal(state.streamingText, "");
    assert.equal(state.streamingReasoning, "");
    assert.equal(state.streamRetryCommittedText, "committed prefix\n");
    assert.equal(state.status, "Request timed out, retrying (1/1)…");
    assert.equal(state.busy, true);
  });

  it("keeps the retry dedup baseline through a pure-text assistant seal", () => {
    // Pure-text turn: no tool card seals between attempt_reset and the
    // final assistant event. The seal effect reads the baseline from state,
    // so the reducer must NOT clear it when the retried stream finalizes.
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Answer this" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "frozen first draft\n" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "attempt_reset", reason: "stream_truncated", attempt: 1 },
    });
    assert.equal(state.streamRetryCommittedText, "frozen first draft\n");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "frozen first draft\ncomplete answer" },
      },
    });
    // Sealed the message but the dedup baseline must survive until the
    // seal effect consumes and clears it.
    assert.equal(state.messages.at(-1)?.kind, "assistant");
    assert.equal(state.streamRetryCommittedText, "frozen first draft\n");

    // Terminal events and the next user turn reset it.
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "done", messages: [] } });
    assert.equal(state.streamRetryCommittedText, undefined);
  });

  it("does not duplicate a streamed assistant seal after tool activity", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Inspect then answer" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "same answer" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read", arguments: {} }] },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "tool_start", call: { id: "call_1", name: "read", arguments: {} } },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "tool_end", call: { id: "call_1", name: "read", arguments: {} }, result: { content: "file" } },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "same answer" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "same answer" } },
    });

    assert.equal(
      state.messages.filter((message) => message.kind === "assistant" && message.text === "same answer").length,
      1,
    );
  });

  it("replaces a reasoning-only seal with the completed assistant", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Explain the code" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "first inspect the architecture" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "" } },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "Here is the architecture" },
      },
    });

    const assistants = state.messages.filter((message) => message.kind === "assistant");
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0]?.text, "Here is the architecture");
    assert.equal(
      assistants[0]?.kind === "assistant" ? assistants[0].reasoning : undefined,
      "first inspect the architecture",
    );
  });

  it("replaces a reasoning-only seal after a subagent card", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Research then answer" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "delegate first" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "subagent", arguments: { task: "Research" } }],
        },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_start",
        call: { id: "call_1", name: "subagent", arguments: { task: "Research" } },
      },
    });
    state = tuiReducer(state, {
      type: "SUBAGENT_EVENT",
      event: {
        type: "subagent_start",
        id: "sub_1",
        task: "Research",
        depth: 1,
        runtime: {
          model: "test-model",
          provider: "test",
          baseUrl: "http://localhost",
          thinkingMode: "fixed",
          modelSwitchSucceeded: true,
        },
      },
    });
    state = tuiReducer(state, {
      type: "SUBAGENT_EVENT",
      event: {
        type: "subagent_end",
        id: "sub_1",
        result: "research result",
        success: true,
        depth: 1,
        turns: 1,
        totalTokens: 10,
        runtime: {
          model: "test-model",
          provider: "test",
          baseUrl: "http://localhost",
          thinkingMode: "fixed",
          modelSwitchSucceeded: true,
        },
        autoDelegationInherited: false,
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: { id: "call_1", name: "subagent", arguments: { task: "Research" } },
        result: { content: "research result" },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "Final research answer" },
      },
    });

    const assistants = state.messages.filter((message) => message.kind === "assistant");
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0]?.kind === "assistant" ? assistants[0].text : undefined, "Final research answer");
    assert.equal(
      assistants[0]?.kind === "assistant" ? assistants[0].reasoning : undefined,
      "delegate first",
    );
    assert.ok(state.messages.some((message) => message.kind === "subagent_call" && message.id === "sub_1"));
  });

  it("shifts reasoning focus when replacing a reasoning-only seal", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Research then answer" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "delegate first" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "" } },
    });
    state = tuiReducer(state, { type: "TOGGLE_MESSAGE_THINKING", index: 1 });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "Final answer" } },
    });

    assert.equal(state.messages.filter((message) => message.kind === "assistant").length, 1);
    assert.deepEqual(state.expandedThinking, [1]);
    assert.equal(state.focusedMessageIndex, 1);
  });

  it("remaps reasoning focus after removing a placeholder before subagent cards", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Research then answer" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "reasoning", text: "delegate first" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "" },
      },
    });
    state = tuiReducer(state, { type: "TOGGLE_MESSAGE_THINKING", index: 1 });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "subagent", arguments: { task: "Research" } }],
        },
      },
    });
    state = tuiReducer(state, {
      type: "SUBAGENT_EVENT",
      event: {
        type: "subagent_start",
        id: "sub_1",
        task: "Research",
        depth: 1,
        runtime: {
          model: "test-model",
          provider: "test",
          baseUrl: "http://localhost",
          thinkingMode: "fixed",
          modelSwitchSucceeded: true,
        },
      },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "Final answer" },
      },
    });

    const finalAssistantIndex = state.messages.findIndex(
      (message) => message.kind === "assistant" && message.text === "Final answer",
    );
    assert.ok(finalAssistantIndex > 0);
    assert.deepEqual(state.expandedThinking, [finalAssistantIndex]);
    assert.equal(state.focusedMessageIndex, finalAssistantIndex);
    assert.equal(
      state.subagentIndexById["sub_1"],
      state.messages.findIndex((message) => message.kind === "subagent_call" && message.id === "sub_1"),
      "the fast prune path must keep the subagent index aligned after removing a placeholder",
    );
    assert.equal(
      state.subagentChange?.index,
      state.subagentIndexById["sub_1"],
      "the dynamic change marker follows the shifted card",
    );
  });

  it("keeps reasoning supplied only by the completed assistant event", () => {
    const state = tuiReducer(
      createInitialState("test-model"),
      {
        type: "LOOP_EVENT",
        event: {
          type: "assistant",
          message: {
            role: "assistant",
            content: "Final answer",
            thinking: [{ type: "thinking", thinking: "provider reasoning" }],
          },
        },
      },
    );

    const assistant = state.messages.find((message) => message.kind === "assistant");
    assert.equal(assistant?.kind === "assistant" ? assistant.text : undefined, "Final answer");
    assert.equal(
      assistant?.kind === "assistant" ? assistant.reasoning : undefined,
      "provider reasoning",
    );
  });

  it("allows the same assistant text in a later turn", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "First question" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "same answer" } },
    });
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "done", messages: [] } });
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Repeat it exactly" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "same answer" } },
    });

    assert.equal(
      state.messages.filter((message) => message.kind === "assistant" && message.text === "same answer").length,
      2,
    );
  });

  it("clears the pending seal on manual cancellation", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Stop this turn" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "partial answer" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "partial answer" } },
    });
    state = tuiReducer(state, { type: "CANCEL_GENERATION" });

    assert.equal(state.streamSealPending, undefined);
  });

  it("clears the pending seal before continuation and automatic continuation", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Continue this turn" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "first answer" } },
    });

    state = tuiReducer(state, { type: "CONTINUE_TURN" });
    assert.equal(state.streamSealPending, undefined);

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant", message: { role: "assistant", content: "second answer" } },
    });
    state = tuiReducer(state, { type: "AUTO_CONTINUE", count: 1, max: 2 });
    assert.equal(state.streamSealPending, undefined);
  });

  it("keeps the existing dedup baseline on a second truncation", () => {
    // While the baseline is set, the commit effect is suppressed, so the
    // retried stream's text never reaches the scrollback. A second
    // truncation must keep the original baseline rather than mixing in
    // uncommitted re-streamed text.
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "Answer this" });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "frozen first draft\n" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "attempt_reset", reason: "stream_truncated", attempt: 1 },
    });
    assert.equal(state.streamRetryCommittedText, "frozen first draft\n");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "assistant_delta", kind: "answer", text: "second draft\nopen tail" },
    });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "attempt_reset", reason: "stream_truncated", attempt: 2 },
    });
    assert.equal(state.streamRetryCommittedText, "frozen first draft\n");
  });

  it("reports automatic continuation without resetting context token usage", () => {
    let state = { ...createInitialState("test-model"), usedTokens: 42_000, contextTokens: 40_000, busy: true };
    state = tuiReducer(state, { type: "AUTO_CONTINUE", count: 1, max: 5 });

    assert.equal(state.busy, true);
    assert.equal(state.usedTokens, 42_000);
    assert.equal(state.contextTokens, 40_000);
    assert.equal(state.status, "Continuing… (1/5)");
  });

  it("scrolls history and re-pins on new user messages", () => {
    let state = createInitialState("test-model");
    for (let i = 0; i < 5; i++) {
      state = tuiReducer(state, { type: "USER_MESSAGE", text: `turn ${i}` });
      state = tuiReducer(state, {
        type: "LOOP_EVENT",
        event: { type: "done", messages: [] },
      });
    }
    assert.equal(state.scrollOffset, 0);

    state = tuiReducer(state, { type: "SCROLL_BY", delta: 2 });
    assert.equal(state.scrollOffset, 2);

    state = tuiReducer(state, { type: "SCROLL_BY", delta: 100 });
    assert.equal(state.scrollOffset, 102);

    state = tuiReducer(state, { type: "SCROLL_TO_BOTTOM" });
    assert.equal(state.scrollOffset, 0);

    state = tuiReducer(state, { type: "SCROLL_TO", offset: 3 });
    assert.equal(state.scrollOffset, 3);

    // New user turns always re-pin to the latest content.
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "fresh" });
    assert.equal(state.scrollOffset, 0);
  });

  it("resets scroll offset on RESET", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "USER_MESSAGE", text: "a" });
    state = tuiReducer(state, { type: "LOOP_EVENT", event: { type: "done", messages: [] } });
    state = tuiReducer(state, { type: "SCROLL_BY", delta: 1 });
    assert.equal(state.scrollOffset, 1);
    state = tuiReducer(state, { type: "RESET" });
    assert.equal(state.scrollOffset, 0);
  });


  it("leaves append anchoring to the measured viewport in the App layer", () => {
    let state = createInitialState("test-model");
    for (let i = 0; i < 3; i++) {
      state = tuiReducer(state, { type: "USER_MESSAGE", text: `turn ${i}` });
      state = tuiReducer(state, {
        type: "LOOP_EVENT",
        event: { type: "done", messages: [] },
      });
    }
    // 3 user messages so far
    assert.equal(state.messages.length, 3);

    state = tuiReducer(state, { type: "SCROLL_BY", delta: 2 });
    assert.equal(state.scrollOffset, 2);

    // The reducer must not add guessed row counts: App.tsx measures the full
    // transcript height and adds the exact delta once after render. Guessing
    // here as well would double the compensation for every appended message.
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "reply" },
      },
    });
    assert.equal(state.messages.length, 4);
    assert.equal(state.scrollOffset, 2);

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "tool_start",
        call: { id: "c1", name: "bash", arguments: { command: "ls" } },
      },
    });
    assert.equal(state.messages.length, 5);
    assert.equal(state.scrollOffset, 2);

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "error", message: "boom" },
    });
    assert.equal(state.messages.length, 6);
    assert.equal(state.scrollOffset, 2);
  });

  it("adds help and other notices as renderable messages", () => {
    const state = tuiReducer(createInitialState("test-model"), {
      type: "ADD_NOTICE",
      title: "Help",
      text: "/help show help",
    });
    assert.deepEqual(state.messages.at(-1), { kind: "notice", title: "Help", text: "/help show help" });
  });

  it("retains the full transcript without a fixed message cap", () => {
    let state = createInitialState("test-model");
    for (let index = 0; index < 500; index += 1) {
      state = tuiReducer(state, { type: "ADD_NOTICE", text: `history-${index}` });
    }

    // The UI transcript is not truncated at a fixed message count; the earliest
    // message is still present so the user can scroll all the way back.
    assert.equal(state.messages.length, 500);
    const first = state.messages[0];
    assert.equal(first?.kind, "notice");
    if (first?.kind === "notice") assert.equal(first.text, "history-0");
    const last = state.messages.at(-1);
    assert.equal(last?.kind, "notice");
    if (last?.kind === "notice") assert.equal(last.text, "history-499");
  });

  it("carries an explicit scroll intent only until the jump is applied", () => {
    let state = createInitialState("test-model");
    state = tuiReducer(state, { type: "SCROLL_TO", offset: 7, intent: "explicit" });
    assert.equal(state.scrollOffset, 7);
    assert.equal(state.explicitScrollIntent, true);

    // The measurement that follows the jump keeps the intent alive even when
    // the max offset is unchanged; dropping it here would re-enable the growth
    // compensation and shift the target.
    state = tuiReducer(state, { type: "SET_MAX_SCROLL_OFFSET", offset: 40, explicitIntent: true });
    assert.equal(state.explicitScrollIntent, true);
    assert.equal(state.maxScrollOffset, 40);

    state = tuiReducer(state, { type: "CLEAR_EXPLICIT_SCROLL_INTENT" });
    assert.equal(state.explicitScrollIntent, undefined);

    // A manual scroll also clears it and clamps against the measured range.
    state = tuiReducer(state, { type: "SCROLL_TO", offset: 9, intent: "explicit" });
    state = tuiReducer(state, { type: "SCROLL_BY", delta: 1 });
    assert.equal(state.explicitScrollIntent, undefined);
    assert.equal(state.scrollOffset, 10);

    // A plain jump is not explicit, and returning to the bottom clears any
    // leftover intent.
    state = tuiReducer(state, { type: "SCROLL_TO", offset: 3 });
    assert.equal(state.explicitScrollIntent, undefined);
    state = tuiReducer(state, { type: "SCROLL_TO", offset: 5, intent: "explicit" });
    state = tuiReducer(state, { type: "SCROLL_TO_BOTTOM" });
    assert.equal(state.scrollOffset, 0);
    assert.equal(state.explicitScrollIntent, undefined);
  });

  it("keeps the earliest user message reachable in a very long session", () => {
    let state = createInitialState("test-model");
    // Simulate a long session: many user/assistant turn pairs. The offload
    // threshold (`transcriptOffloadThreshold`, default 0) drops oldest
    // entries from memory but always preserves the first user prompt, so the
    // conversation origin stays scroll-reachable — matching Antigravity-style
    // history instead of the old hard 500-message truncation.
    for (let turn = 0; turn < 1500; turn += 1) {
      state = tuiReducer(state, { type: "USER_MESSAGE", text: `user-${turn}` });
      state = tuiReducer(state, {
        type: "LOOP_EVENT",
        event: { type: "assistant", message: { role: "assistant", content: `assistant-${turn}` } },
      });
    }

    // Offload is disabled by default (threshold 0), so the entire 1500-turn
    // transcript (3000 messages + the initial state) stays resident — scrolling
    // is physically continuous like Antigravity with no reconstruction gap.
    assert.ok(state.messages.length >= 3000, `transcript retained in memory, got ${state.messages.length}`);
    const firstUser = state.messages.find((m) => m.kind === "user");
    assert.ok(firstUser !== undefined, "earliest user prompt preserved");
    if (firstUser && firstUser.kind === "user") assert.equal(firstUser.text, "user-0");
    // The most recent turn is always present (bottom-anchored scroll).
    const last = state.messages.at(-1);
    assert.ok(last !== undefined);
    if (last && last.kind === "assistant") assert.equal(last.text, "assistant-1499");
  });

  it("keeps the active run status when a notice arrives", () => {
    const running = tuiReducer(createInitialState("test-model"), { type: "USER_MESSAGE", text: "working" });
    const state = tuiReducer({ ...running, status: "Running command" }, {
      type: "ADD_NOTICE",
      title: "Background task completed",
      text: "build: completed",
    });
    assert.equal(state.busy, true);
    assert.equal(state.status, "Running command");
  });
});
