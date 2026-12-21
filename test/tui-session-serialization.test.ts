import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createSessionPickerState,
  fromPersistedTodos,
  findSessionByPrefix,
  formatAmbiguousSessionNotice,
  moveSessionPicker,
  resolveSessionByPrefix,
  getExplicitStartupSessionId,
  getStartupSessionRequest,
  parseResumeCommand,
  restoreTuiSession,
  selectedSessionFromPicker,
  toPersistedTodos,
  getResumeMessageCandidates,
  messageBoundaryForSelection,
} from "../src/tui/session-serialization.ts";
import type { AgentMessage } from "../src/types.ts";
import { nextTodoRevision } from "../src/todo.ts";

describe("TUI session serialization", () => {
  it("moves through session picker candidates and returns the selected session", () => {
    const picker = createSessionPickerState("resume", [
      { id: "first", createdAt: 1, lastActiveAt: 3, messageCount: 1, preview: "one" },
      { id: "second", createdAt: 1, lastActiveAt: 2, messageCount: 1, preview: "two" },
    ], false);
    assert.equal(selectedSessionFromPicker(picker)?.id, "first");
    assert.equal(selectedSessionFromPicker(moveSessionPicker(picker, 1))?.id, "second");
    assert.equal(selectedSessionFromPicker(moveSessionPicker(picker, -1))?.id, "second");
    assert.equal(selectedSessionFromPicker(moveSessionPicker(picker, 2))?.id, "first");
    const loadingPicker = createSessionPickerState("resume");
    assert.equal(moveSessionPicker(loadingPicker, 1), loadingPicker);
    assert.equal(selectedSessionFromPicker(createSessionPickerState("resume", [], false)), undefined);
  });

  it("starts a fresh session unless a session id is explicitly supplied", () => {
    assert.equal(getExplicitStartupSessionId({}), undefined);
    assert.equal(getExplicitStartupSessionId({ MINI_AGENT_SESSION_ID: "  session-123  " }), "session-123");
    assert.equal(getExplicitStartupSessionId({ MINI_AGENT_SESSION_ID: "   " }), undefined);
  });

  it("parses --continue and --resume startup requests for every TUI entrypoint", () => {
    assert.deepEqual(getStartupSessionRequest(["--continue"], {}), {
      sessionId: undefined,
      resume: true,
      continueSession: true,
      fork: false,
    });
    assert.deepEqual(getStartupSessionRequest(["--continue"], { MINI_AGENT_SESSION_ID: "older-session" }), {
      sessionId: undefined,
      resume: true,
      continueSession: true,
      fork: false,
    });
    assert.deepEqual(getStartupSessionRequest(["--resume", "abc123", "--fork-session"], {}), {
      sessionId: "abc123",
      resume: true,
      continueSession: false,
      fork: true,
    });
    assert.deepEqual(getStartupSessionRequest(["--resume"], { MINI_AGENT_SESSION_ID: "env-session" }), {
      sessionId: "env-session",
      resume: true,
      continueSession: false,
      fork: false,
    });
    assert.deepEqual(getStartupSessionRequest(["--fork-session"], {}), {
      sessionId: undefined,
      resume: true,
      continueSession: false,
      fork: true,
    });
  });

  it("parses complete resume commands with or without the slash", () => {
    assert.deepEqual(parseResumeCommand("/resume abc"), { prefix: "abc" });
    assert.deepEqual(parseResumeCommand(" /ReSuMe  "), { prefix: "" });
    assert.deepEqual(parseResumeCommand("resume abc"), { prefix: "abc" });
    assert.deepEqual(parseResumeCommand("resume"), { prefix: "" });
    assert.equal(parseResumeCommand("/resumexyz"), undefined);
    assert.equal(parseResumeCommand("resumexyz"), undefined);
    assert.equal(findSessionByPrefix([
      { id: "abc-1", createdAt: 1, lastActiveAt: 2, messageCount: 1, preview: "first" },
      { id: "def-2", createdAt: 1, lastActiveAt: 1, messageCount: 1, preview: "second" },
    ], "def")?.id, "def-2");

    const sessions = [
      { id: "abc-1", createdAt: 1, lastActiveAt: 2, messageCount: 1, preview: "first" },
      { id: "abc-2", createdAt: 1, lastActiveAt: 1, messageCount: 1, preview: "second" },
    ];
    assert.equal(findSessionByPrefix(sessions, "abc"), undefined);
    assert.deepEqual(resolveSessionByPrefix(sessions, "abc").candidates.map(({ id }) => id), ["abc-1", "abc-2"]);
    assert.equal(resolveSessionByPrefix(sessions, "abc-2").session?.id, "abc-2");
    assert.match(formatAmbiguousSessionNotice("abc", sessions), /abc-1/);
    assert.match(formatAmbiguousSessionNotice("abc", sessions), /msgs=1/);
  });

  it("round-trips rich todo status, source, and error through persistence", () => {
    const todos = [
      { id: "done", content: "Done", activeForm: "Finishing", status: "completed" as const, source: "model" as const },
      { id: "failed", content: "Failed", activeForm: "Retrying", status: "failed" as const, source: "plan" as const, error: "nope" },
      { id: "skipped", content: "Skipped", activeForm: "Skipping", status: "skipped" as const, source: "plan" as const },
    ];

    const persisted = toPersistedTodos(todos);
    assert.deepEqual(persisted, todos);
    assert.deepEqual(fromPersistedTodos(persisted), todos);
  });

  it("advances generated todo revisions beyond a restored session version", () => {
    restoreTuiSession({ id: "saved", createdAt: 1, messages: [], todos: [], todoVersion: 100_000 }, "system");
    assert.ok(nextTodoRevision() > 100_000);
  });

  it("maps selectable resume messages to safe visible boundaries", () => {
    const messages: AgentMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "inspect", id: "u1" },
      { role: "assistant", content: "", id: "a1", toolCalls: [{ id: "call", name: "read", arguments: {} }] },
      { role: "tool", toolCallId: "call", name: "read", content: "contents" },
      { role: "assistant", content: "done", id: "a2" },
    ];
    const candidates = getResumeMessageCandidates(messages);
    assert.deepEqual(candidates.map((candidate) => ({ role: candidate.role, text: candidate.text, boundary: candidate.boundary })), [
      { role: "user", text: "inspect", boundary: 1 },
      { role: "assistant", text: "", boundary: 3 },
      { role: "assistant", text: "done", boundary: 4 },
    ]);
    assert.equal(messageBoundaryForSelection(candidates, 1), 3);
    assert.equal(messageBoundaryForSelection(candidates, 99), undefined);
  });

  it("restores history through the supplied session boundary", () => {
    const session = {
      id: "session",
      createdAt: 1,
      messages: [{ role: "user", content: "hello" }] as AgentMessage[],
      todoVersion: 7,
    };
    const restored = restoreTuiSession(session, "system", (value, prompt) => [
      { role: "system", content: prompt },
      ...value.messages,
    ]);

    assert.deepEqual(restored.history, [
      { role: "system", content: "system" },
      { role: "user", content: "hello" },
    ]);
    assert.equal(restored.todoRevision, 7);
  });

  it("carries the saved Todo panel view mode through a restore", () => {
    const session = { id: "s", createdAt: 1, messages: [] as AgentMessage[], todoViewMode: "hidden" as const };
    const restored = restoreTuiSession(session, "system");
    assert.equal(restored.todoViewMode, "hidden");
  });

  it("leaves the view mode undefined when the record predates the field", () => {
    // An older snapshot has no `todoViewMode`; the reducer then keeps the fresh
    // default, so resuming behaves exactly as before the field existed.
    const restored = restoreTuiSession({ id: "s", createdAt: 1, messages: [] }, "system");
    assert.equal(restored.todoViewMode, undefined);
  });

  it("ignores a persisted view mode that is not a known mode", () => {
    const session = { id: "s", createdAt: 1, messages: [], todoViewMode: "bogus" as never };
    assert.equal(restoreTuiSession(session, "system").todoViewMode, undefined);
  });
});
