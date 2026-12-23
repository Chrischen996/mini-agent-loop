import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { truncateSessionMessages } from "../src/server.ts";
import { SessionStore } from "../src/session-store.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import type { TodoItem } from "../src/tools/todo.ts";
import type { ExecutionPlan } from "../src/plan/types.ts";

describe("SessionStore", () => {
  it("round-trips an unanswered spec clarification with its original capture across a restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-spec-clarification-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "spec-clarification",
        createdAt: Date.now(),
        permissionMode: "plan",
        pendingQuestion: {
          question: "Which cache should the requirement use?",
          options: ["Redis", "SQLite"],
        },
        pendingSpecCapture: { prompt: "Ship the cache layer for the billing service." },
        messages: [{ role: "user", content: "/specdev ship the cache layer" }],
      });

      const restored = await new SessionStore(root).load("spec-clarification");
      assert.deepEqual(restored?.pendingQuestion, {
        question: "Which cache should the requirement use?",
        options: ["Redis", "SQLite"],
      });
      assert.deepEqual(restored?.pendingSpecCapture, {
        prompt: "Ship the cache layer for the billing service.",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears a pending spec capture when a later snapshot finishes clarification", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-spec-capture-clear-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "spec-capture-clear",
        createdAt: Date.now(),
        pendingQuestion: { question: "Which cache?", workflow: "specdev-clarification" },
        pendingSpecCapture: { prompt: "Ship the cache layer." },
        messages: [{ role: "user", content: "/specdev ship the cache layer" }],
      });
      await store.save({
        id: "spec-capture-clear",
        createdAt: Date.now(),
        messages: [
          { role: "user", content: "/specdev ship the cache layer" },
          { role: "user", content: "Redis" },
          { role: "assistant", content: "## 验收标准\n- [ ] Redis is used" },
        ],
      });

      const restored = await new SessionStore(root).load("spec-capture-clear");
      assert.equal(restored?.pendingQuestion, undefined);
      assert.equal(restored?.pendingSpecCapture, undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips an unanswered ask_user question across a restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-question-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "pending-question",
        createdAt: Date.now(),
        permissionMode: "plan",
        pendingQuestion: {
          question: "Which branch should I use?",
          options: ["main", "dev"],
          multiSelect: false,
          reason: "both match the ticket",
        },
        messages: [{ role: "user", content: "ship the fix" }],
      });

      const restored = await new SessionStore(root).load("pending-question");
      assert.deepEqual(restored?.pendingQuestion, {
        question: "Which branch should I use?",
        options: ["main", "dev"],
        multiSelect: false,
        reason: "both match the ticket",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears a persisted question once a later snapshot answers it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-question-clear-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "cleared-question",
        createdAt: Date.now(),
        permissionMode: "plan",
        pendingQuestion: { question: "Which file?" },
        messages: [{ role: "user", content: "pick one" }],
      });
      await store.save({
        id: "cleared-question",
        createdAt: Date.now(),
        permissionMode: "plan",
        messages: [
          { role: "user", content: "pick one" },
          { role: "user", content: "answered already" },
        ],
      });

      const restored = await new SessionStore(root).load("cleared-question");
      assert.equal(restored?.pendingQuestion, undefined, "an answered question must not come back");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips an unanswered mode request across a restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-mode-request-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "pending-mode",
        createdAt: Date.now(),
        permissionMode: "plan",
        pendingModeRequest: { mode: "bypass", reason: "needs to write files" },
        messages: [{ role: "user", content: "fix the bug" }],
      });

      // A fresh instance simulates the next TUI launch reading from disk.
      const restored = await new SessionStore(root).load("pending-mode");
      assert.deepEqual(restored?.pendingModeRequest, {
        mode: "bypass",
        reason: "needs to write files",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears a persisted mode request once a later snapshot answers it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-mode-request-clear-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "cleared-mode",
        createdAt: Date.now(),
        permissionMode: "plan",
        pendingModeRequest: { mode: "bypass", reason: "needs to write files" },
        messages: [{ role: "user", content: "fix the bug" }],
      });
      // The user accepted: the mode moved and the card is gone.
      await store.save({
        id: "cleared-mode",
        createdAt: Date.now(),
        permissionMode: "bypass",
        messages: [{ role: "user", content: "fix the bug" }],
      });

      const restored = await new SessionStore(root).load("cleared-mode");
      assert.equal(restored?.permissionMode, "bypass");
      assert.equal(restored?.pendingModeRequest, undefined, "a resolved request must not come back");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips TUI model snapshots without exposing API keys in session metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-model-snapshot-"));
    try {
      const store = new SessionStore(root);
      await store.save({
        id: "tui-model-snapshot",
        createdAt: Date.now(),
        modelId: "gateway/model-a",
        modelConfig: {
          ...makeLlmConfig({ model: "gpt-4o-mini", apiKey: "session-secret", baseUrl: "https://gateway.example/v1" }),
          provider: "gateway",
          modelId: "gateway/gpt-4o-mini",
        },
        subagentModelConfigs: {
          researcher: {
            ...makeLlmConfig({ model: "gpt-4o-mini", apiKey: "role-secret", baseUrl: "https://role.example/v1" }),
            modelId: "openai/gpt-4o-mini",
          },
        },
        messages: [{ role: "user", content: "hello" }],
      });

      const restored = await store.load("tui-model-snapshot");
      assert.equal(restored?.modelConfig?.apiKey, "session-secret");
      assert.equal(restored?.subagentModelConfigs?.researcher?.apiKey, "role-secret");
      const meta = await readFile(path.join(root, "tui-model-snapshot", "meta.json"), "utf8");
      assert.doesNotMatch(meta, /session-secret|role-secret/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("truncates an incomplete assistant tool-call block as one unit", () => {
    const messages = truncateSessionMessages([
      { role: "system", content: "system" },
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call-one", name: "read", arguments: {} },
          { id: "call-two", name: "read", arguments: {} },
        ],
      },
      { role: "tool", toolCallId: "call-one", name: "read", content: "one" },
      { role: "tool", toolCallId: "call-two", name: "read", content: "two" },
      { role: "assistant", content: "complete" },
    ], 3);

    assert.deepEqual(messages.map((message) => message.role), ["system", "user"]);
  });

  it("evicts sessions that exceed TTL on load", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-ttl-"));
    try {
      const store = new SessionStore(root, { sessionTtlMs: 1_000 });
      const old = { id: "old-session", createdAt: Date.now() - 5_000, messages: [{ role: "user" as const, content: "old" }] };
      const recent = { id: "recent-session", createdAt: Date.now(), messages: [{ role: "user" as const, content: "new" }] };
      await store.create(old);
      await store.create(recent);
      await store.compact({
        ...old,
        lastActiveAt: Date.now() - 5_000,
      });

      const loaded = await new SessionStore(root, { sessionTtlMs: 1_000 }).loadAll();
      assert.equal(loaded.has("old-session"), false, "expired session should be evicted");
      assert.equal(loaded.has("recent-session"), true, "recent session should remain");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not bypass TTL when loading an explicit session id", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-explicit-ttl-"));
    try {
      const store = new SessionStore(root, { sessionTtlMs: 1_000 });
      const stale = {
        id: "expired-explicit",
        createdAt: Date.now() - 2_000,
        messages: [{ role: "user" as const, content: "stale" }],
      };
      await store.create(stale);
      await store.compact({ ...stale, lastActiveAt: Date.now() - 2_000 });

      assert.equal(await store.load("expired-explicit"), undefined);
      await assert.rejects(
        readFile(path.join(root, "expired-explicit", "events.jsonl")),
        /ENOENT/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("evicts oldest sessions when exceeding maxSessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-max-"));
    try {
      const store = new SessionStore(root, { maxSessions: 2 });
      const now = Date.now();
      const s1 = { id: "session-1", createdAt: now - 3000, messages: [{ role: "user" as const, content: "1" }] };
      const s2 = { id: "session-2", createdAt: now - 2000, messages: [{ role: "user" as const, content: "2" }] };
      const s3 = { id: "session-3", createdAt: now - 1000, messages: [{ role: "user" as const, content: "3" }] };
      await store.create(s1);
      await store.create(s2);
      await store.create(s3);

      const loaded = await new SessionStore(root, { maxSessions: 2 }).loadAll();
      assert.equal(loaded.size, 2, "should keep only 2 sessions");
      assert.equal(loaded.has("session-1"), false, "oldest should be evicted");
      assert.equal(loaded.has("session-2"), true);
      assert.equal(loaded.has("session-3"), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores messages from JSONL snapshots and skips malformed records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-store-"));
    try {
      const session = {
        id: "session-test",
        createdAt: Date.now(),
        messages: [
          { role: "system" as const, content: "system" },
          { role: "user" as const, content: "hello" },
        ],
      };
      const store = new SessionStore(root);
      await store.create(session);
      await appendFile(path.join(root, session.id, "events.jsonl"), "{broken json}\n", "utf8");

      const restored = await new SessionStore(root).loadAll();
      assert.deepEqual(restored.get(session.id)?.messages, session.messages);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips fork metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-fork-"));
    try {
      const store = new SessionStore(root);
      await store.create({
        id: "child-session",
        createdAt: Date.now(),
        parentSessionId: "parent-session",
        forkedFromMessage: 3,
        forkedFromMessageId: "msg-parent-3",
        messages: [],
      });
      const restored = await store.loadAll();
      assert.equal(restored.get("child-session")?.parentSessionId, "parent-session");
      assert.equal(restored.get("child-session")?.forkedFromMessage, 3);
      assert.equal(restored.get("child-session")?.forkedFromMessageId, "msg-parent-3");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips the session thinking mode and current level", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-thinking-"));
    try {
      const store = new SessionStore(root);
      await store.create({
        id: "adaptive-session",
        createdAt: Date.now(),
        thinkingMode: "adaptive",
        thinkingLevel: "high",
        messages: [{ role: "user", content: "continue the task" }],
      });

      const restored = await new SessionStore(root).loadAll();
      assert.equal(restored.get("adaptive-session")?.thinkingMode, "adaptive");
      assert.equal(restored.get("adaptive-session")?.thinkingLevel, "high");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips Claude thinking signatures on assistant messages", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-thinking-parts-"));
    try {
      const store = new SessionStore(root);
      const messages = [
        { role: "user" as const, content: "inspect the file" },
        {
          role: "assistant" as const,
          content: "I'll read it.",
          thinking: [
            {
              type: "thinking" as const,
              thinking: "need to inspect the file first",
              thinkingSignature: "sig_abc",
            },
          ],
          toolCalls: [{ id: "toolu_1", name: "read", arguments: { path: "src/loop.ts" } }],
        },
      ];
      await store.create({
        id: "thinking-parts",
        createdAt: Date.now(),
        messages,
      });

      const restored = await new SessionStore(root).load("thinking-parts");
      const assistant = restored?.messages.find((message) => message.role === "assistant");
      assert.equal(assistant?.role, "assistant");
      if (assistant?.role !== "assistant") return;
      assert.deepEqual(assistant.thinking, [
        {
          type: "thinking",
          thinking: "need to inspect the file first",
          thinkingSignature: "sig_abc",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips active skill names", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-skills-"));
    try {
      const store = new SessionStore(root);
      await store.create({
        id: "skill-session",
        createdAt: Date.now(),
        skillNames: ["research", "review"],
        messages: [{ role: "user", content: "continue the task" }],
      });

      const restored = await new SessionStore(root).loadAll();
      assert.deepEqual(restored.get("skill-session")?.skillNames, ["research", "review"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips todo snapshots and their version", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-todos-"));
    try {
      const todos: TodoItem[] = [
        { id: "todo-1", content: "Persist this todo", status: "in_progress" },
      ];
      const store = new SessionStore(root);
      await store.create({
        id: "todo-session",
        createdAt: Date.now(),
        messages: [],
        todos,
        todoVersion: 4,
      });

      const restored = await store.loadAll();
      assert.deepEqual(restored.get("todo-session")?.todos, todos);
      assert.equal(restored.get("todo-session")?.todoVersion, 4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("defaults missing todo fields for legacy sessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-legacy-"));
    try {
      const sessionId = "legacy-session";
      await mkdir(path.join(root, sessionId), { recursive: true });
      await appendFile(
        path.join(root, sessionId, "events.jsonl"),
        `${JSON.stringify({
          type: "session_created",
          sessionId,
          createdAt: Date.now(),
          permissionMode: "approval",
        })}\n${JSON.stringify({
          type: "session_snapshot",
          sessionId,
          createdAt: Date.now(),
          permissionMode: "approval",
          messages: [],
        })}\n`,
        "utf8",
      );

      const restored = await new SessionStore(root).loadAll();
      assert.deepEqual(restored.get(sessionId)?.todos, []);
      assert.equal(restored.get(sessionId)?.todoVersion, 0);
      assert.equal(restored.get(sessionId)?.permissionMode, "plan");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compacts events.jsonl to a single snapshot after the threshold", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-compact-"));
    try {
      const store = new SessionStore(root, { compactThreshold: 3 });
      const session = {
        id: "compact-session",
        createdAt: Date.now(),
        messages: [{ role: "user" as const, content: "v1" }],
      };
      await store.create(session);
      for (const version of ["v2", "v3", "v4", "v5"]) {
        session.messages = [{ role: "user" as const, content: version }];
        await store.save(session);
      }

      const raw = await readFile(path.join(root, session.id, "events.jsonl"), "utf8");
      const lines = raw.split("\n").filter((line) => line.trim().length > 0);
      assert.ok(lines.length < 5, `expected compaction, got ${lines.length} lines`);
      // The surviving snapshot must be the latest state.
      const restored = await new SessionStore(root).loadAll();
      assert.equal(restored.get(session.id)?.messages[0]?.role, "user");
      assert.equal(restored.get(session.id)?.messages[0]?.content, "v5");
      assert.match(restored.get(session.id)?.messages[0]?.id ?? "", /^msg_[a-f0-9]{24}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes append-only history updates as session_delta events", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-delta-"));
    try {
      const store = new SessionStore(root);
      const first = { role: "user" as const, content: "one" };
      const second = { role: "assistant" as const, content: "two" };
      const session = { id: "delta-session", createdAt: Date.now(), messages: [first] };
      await store.create(session);
      await store.save({ ...session, messages: [first, second] });

      const events = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; appendedMessages?: unknown[] });
      assert.deepEqual(events.map((event) => event.type), [
        "session_created",
        "session_snapshot",
        "session_delta",
      ]);
      assert.equal(events[2]?.appendedMessages?.length, 1);

      const restored = await new SessionStore(root).load(session.id);
      assert.deepEqual(restored?.messages.map((message) => message.content), ["one", "two"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes a metadata-only delta without repeating the transcript", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-delta-meta-"));
    try {
      const store = new SessionStore(root);
      const first = { role: "user" as const, content: "one" };
      const session = { id: "delta-meta", createdAt: Date.now(), messages: [first] };
      await store.create(session);
      const todos: TodoItem[] = [{ id: "todo-1", content: "ship it", status: "pending" }];
      await store.save({ ...session, messages: [first], todos, todoVersion: 2 });

      const delta = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; appendedMessages?: unknown[] })
        .at(-1);
      assert.equal(delta?.type, "session_delta");
      assert.equal(delta?.appendedMessages?.length, 0);

      const restored = await new SessionStore(root).load(session.id);
      assert.deepEqual(restored?.todos, todos);
      assert.equal(restored?.todoVersion, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to a full snapshot when the history is replaced", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-delta-replace-"));
    try {
      const store = new SessionStore(root);
      const first = { role: "user" as const, content: "original" };
      const session = { id: "delta-replace", createdAt: Date.now(), messages: [first] };
      await store.create(session);
      await store.save({
        ...session,
        messages: [{ role: "user" as const, content: "rewritten" }],
      });

      const last = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string })
        .at(-1);
      assert.equal(last?.type, "session_snapshot");
      assert.equal((await new SessionStore(root).load(session.id))?.messages[0]?.content, "rewritten");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compacts a log built from deltas into the latest snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-delta-compact-"));
    try {
      const store = new SessionStore(root, { compactThreshold: 3 });
      const messages: Array<{ role: "user" | "assistant"; content: string }> = [
        { role: "user", content: "v1" },
      ];
      const session = { id: "delta-compact", createdAt: Date.now(), messages };
      await store.create(session);
      for (const version of ["v2", "v3", "v4", "v5"]) {
        messages.push({ role: "assistant" as const, content: version });
        await store.save({ ...session, messages });
      }

      const restored = await new SessionStore(root).load(session.id);
      assert.deepEqual(restored?.messages.map((message) => message.content), ["v1", "v2", "v3", "v4", "v5"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads a single session by id via load()", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-load-"));
    try {
      const store = new SessionStore(root);
      const session = {
        id: "single-session",
        createdAt: Date.now(),
        messages: [{ role: "user" as const, content: "hello" }],
      };
      await store.create(session);

      const loaded = await store.load("single-session");
      assert.equal(loaded?.id, "single-session");
      assert.deepEqual(loaded?.messages, session.messages);
      assert.equal(await store.load("missing-session"), undefined);
      // Path traversal attempts are rejected.
      assert.equal(await store.load("../escape"), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unsafe session ids before touching the filesystem", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-id-validation-"));
    try {
      const store = new SessionStore(root);
      const unsafe = { id: "../outside", createdAt: Date.now(), messages: [] };

      await assert.rejects(store.save(unsafe), /Invalid session id/);
      await assert.rejects(store.create(unsafe), /Invalid session id/);
      await assert.rejects(store.remove("../outside"), /Invalid session id/);
      await assert.rejects(store.compact(unsafe), /Invalid session id/);
      assert.equal(await store.load("../outside"), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists sessions most-recently-active first with previews", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-list-"));
    try {
      const store = new SessionStore(root);
      const older = { id: "older", createdAt: Date.now() - 10_000, messages: [{ role: "user" as const, content: "first question" }] };
      const newer = { id: "newer", createdAt: Date.now() - 20_000, messages: [{ role: "user" as const, content: "second question" }] };
      await store.create(older);
      // Ensure distinct lastActiveAt ordering despite coarse timestamps.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.create(newer);

      const list = await store.listSessions();
      assert.equal(list.length, 2);
      assert.equal(list[0]!.id, "newer", "most recently active should be first");
      assert.equal(list[0]!.preview, "second question");
      assert.ok(list[0]!.lastActiveAt >= list[1]!.lastActiveAt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("excludes system-only sessions without spending a resume-list slot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-list-filter-"));
    try {
      const store = new SessionStore(root, { maxSessions: 1 });
      await store.create({
        id: "system-only",
        createdAt: Date.now(),
        messages: [{ role: "system", content: "system prompt" }],
      });
      await store.create({
        id: "older-user",
        createdAt: Date.now(),
        messages: [{ role: "user", content: "older prompt" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.create({
        id: "newer-user",
        createdAt: Date.now(),
        messages: [{ role: "system", content: "system prompt" }, { role: "user", content: "newer prompt" }],
      });

      assert.deepEqual((await store.listSessions()).map((session) => session.id), ["newer-user"]);
      const loaded = await new SessionStore(root, { maxSessions: 1 }).loadAll();
      assert.equal(loaded.has("newer-user"), true, "a system-only record must not evict a resumable session");
      assert.equal(loaded.has("system-only"), true, "non-expired records remain loadable for compatibility");
      assert.equal((await store.load("system-only"))?.messages.length, 1);
      assert.equal(await store.load("older-user"), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans expired system-only sessions while listing resumable sessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-list-expired-system-"));
    try {
      const store = new SessionStore(root, { sessionTtlMs: 1_000 });
      const stale = {
        id: "expired-system-only",
        createdAt: Date.now(),
        messages: [{ role: "system" as const, content: "system prompt" }],
      };
      await store.create(stale);
      await store.compact({ ...stale, lastActiveAt: Date.now() - 5_000 });

      assert.deepEqual(await store.listSessions(), []);
      await assert.rejects(
        readFile(path.join(root, stale.id, "events.jsonl")),
        /ENOENT/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips lastActiveAt and evicts by recency over maxSessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-recency-"));
    try {
      const store = new SessionStore(root);
      const stale = { id: "stale", createdAt: Date.now() - 30_000, messages: [] };
      const freshOld = { id: "fresh-old", createdAt: Date.now() - 20_000, messages: [] };
      await store.create(stale);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.create(freshOld);
      // Refresh the stale session so its lastActiveAt is now the newest even
      // though createdAt is oldest — eviction must keep it.
      await store.save(stale);

      const loaded = await new SessionStore(root, { maxSessions: 1 }).loadAll();
      assert.equal(loaded.size, 1);
      assert.equal(loaded.has("stale"), true, "recently-active session should survive");
      const restored = loaded.get("stale")!;
      assert.ok(restored.lastActiveAt !== undefined, "lastActiveAt should round-trip");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("filters sessions by workspace scope", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-workspace-"));
    try {
      const first = new SessionStore(root, { workspaceId: "/workspace/one" });
      const second = new SessionStore(root, { workspaceId: "/workspace/two" });
      await first.create({ id: "one", createdAt: Date.now(), messages: [{ role: "user", content: "one" }] });
      await second.create({ id: "two", createdAt: Date.now(), messages: [{ role: "user", content: "two" }] });

      assert.equal((await first.listSessions()).map((item) => item.id).join(), "one");
      assert.equal((await second.listSessions()).map((item) => item.id).join(), "two");
      assert.equal(await first.load("two"), undefined);
      assert.equal((await new SessionStore(root).listSessions()).length, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("matches workspaces across equivalent path spellings", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-path-spelling-"));
    try {
      const writer = new SessionStore(root, { workspaceId: "C:\\Project\\Mini-Agent-Loop\\" });
      const reader = new SessionStore(root, { workspaceId: "c:/project/mini-agent-loop" });
      const other = new SessionStore(root, { workspaceId: "/Users/chenjiaxu/mini-agent-loop" });
      await writer.create({
        id: "windows-path-session",
        createdAt: Date.now(),
        messages: [{ role: "user", content: "windows" }],
      });

      assert.equal((await reader.listSessions()).map((item) => item.id).join(), "windows-path-session");
      assert.equal(await reader.load("windows-path-session").then((item) => item?.id), "windows-path-session");
      assert.equal((await other.listSessions()).length, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("claims legacy unscoped sessions for the first workspace that opens them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-legacy-scope-"));
    try {
      const legacy = new SessionStore(root);
      await legacy.create({
        id: "legacy-scope-session",
        createdAt: Date.now(),
        messages: [{ role: "user", content: "old prompt" }],
      });

      const firstWorkspace = new SessionStore(root, { workspaceId: "/workspace/first" });
      const restored = await firstWorkspace.load("legacy-scope-session");
      assert.equal(restored?.workspaceId, "/workspace/first");
      assert.equal(restored?.messages[0]?.content, "old prompt");

      const secondWorkspace = new SessionStore(root, { workspaceId: "/workspace/second" });
      assert.equal(await secondWorkspace.load("legacy-scope-session"), undefined);
      assert.deepEqual(
        (await firstWorkspace.listSessions()).map((item) => item.id),
        ["legacy-scope-session"],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats null currentPlan as an explicit clear", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-plan-clear-"));
    try {
      const store = new SessionStore(root);
      const plan: ExecutionPlan = {
        id: "plan-1",
        sessionId: "plan-session",
        createdAt: Date.now(),
        summary: "do it",
        steps: [],
        risks: [],
        requiredTools: [],
        status: "draft",
      };
      await store.create({ id: "plan-session", createdAt: Date.now(), currentPlan: plan, messages: [] });
      await store.save({ id: "plan-session", createdAt: Date.now(), currentPlan: undefined, messages: [] });

      assert.equal((await store.load("plan-session"))?.currentPlan, undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes concurrent saves without losing snapshots", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-lock-"));
    try {
      const first = new SessionStore(root, { compactThreshold: 100 });
      const second = new SessionStore(root, { compactThreshold: 100 });
      const session = { id: "locked-session", createdAt: Date.now(), messages: [] };
      await first.create(session);
      await Promise.all([
        first.save({ ...session, messages: [{ role: "user", content: "first" }] }),
        second.save({ ...session, messages: [{ role: "user", content: "second" }] }),
      ]);

      const lines = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .split("\n")
        .filter(Boolean);
      assert.equal(lines.length, 4);
      assert.ok(["first", "second"].includes((await new SessionStore(root).load(session.id))?.messages[0]?.content as string));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the header cache in sync when another process appends", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-header-cache-"));
    try {
      const first = new SessionStore(root, { compactThreshold: 100 });
      const second = new SessionStore(root, { compactThreshold: 100 });
      const session = { id: "shared-session", createdAt: Date.now(), messages: [] };
      await first.create(session);

      // Populate first's header cache, then let another store append a full
      // snapshot. The size/mtime fingerprint must invalidate the cached header
      // so the next save still sees the real record instead of recreating it.
      await first.save({ ...session, messages: [{ role: "user", content: "warm" }] });
      await second.save({ ...session, messages: [{ role: "user", content: "external" }] });
      await first.save({ ...session, messages: [{ role: "user", content: "after-external" }] });

      const lines = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .split("\n")
        .filter(Boolean);
      assert.equal(lines.filter((line) => line.includes('"type":"session_created"')).length, 1);
      assert.equal(
        (await new SessionStore(root).load(session.id))?.messages[0]?.content,
        "after-external",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("forces a full snapshot when another process wrote after our base", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-delta-external-"));
    try {
      const first = new SessionStore(root, { compactThreshold: 100 });
      const second = new SessionStore(root, { compactThreshold: 100 });
      const base = { role: "user" as const, content: "base" };
      const session = { id: "delta-external", createdAt: Date.now(), messages: [base] };
      await first.create(session);
      await first.save({ ...session, messages: [base] });

      await second.save({
        ...session,
        messages: [base, { role: "assistant" as const, content: "external" }],
      });
      await first.save({
        ...session,
        messages: [base, { role: "assistant" as const, content: "ours" }],
      });

      const events = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      assert.equal(events.at(-1)?.type, "session_snapshot", "foreign base must not receive a delta");
      assert.deepEqual(
        (await new SessionStore(root).load(session.id))?.messages.map((message) => message.content),
        ["base", "ours"],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps create() from appending a second session_created event", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-session-create-once-"));
    try {
      const store = new SessionStore(root);
      const session = { id: "create-once", createdAt: Date.now(), messages: [] };
      await store.create(session);
      await assert.rejects(store.create(session), /Session already exists/);

      const events = (await readFile(path.join(root, session.id, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      assert.equal(events.filter((event) => event.type === "session_created").length, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
