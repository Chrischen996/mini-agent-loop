import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageHeightCache, selectMessageViewport } from "../src/tui/message-viewport.ts";
import type { ChatMessage } from "../src/tui/state.ts";

const base = {
  streamingText: "",
  streamingReasoning: "",
  busy: false,
  thinkingMode: "summary" as const,
  expandedThinking: [],
  scrollOffset: 0,
  availableHeight: 12,
  width: 80,
};

function transcript(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => (
    index % 2 === 0
      ? { kind: "user", id: `u${index}`, text: `user ${index}` }
      : { kind: "assistant", id: `a${index}`, text: `assistant ${index}` }
  )) as ChatMessage[];
}

function rowTexts(viewport: ReturnType<typeof selectMessageViewport>): string[] {
  return viewport.items.flatMap((item) => (
    item.kind === "history_hint" ? [item.direction] : item.rows.map((row) => row.text)
  ));
}

test("appending to the transcript reuses the projected prefix and matches a cold projection", () => {
  const messages = transcript(40);
  const cache = new MessageHeightCache();
  const first = selectMessageViewport({ ...base, messages, cache });

  const appended = [...messages, { kind: "user", id: "new", text: "latest question" } as ChatMessage];
  const warm = selectMessageViewport({ ...base, messages: appended, cache });
  const cold = selectMessageViewport({ ...base, messages: appended, cache: new MessageHeightCache() });

  assert.deepEqual(rowTexts(warm), rowTexts(cold), "warm append must render the same rows as a cold build");
  assert.equal(warm.totalHeight, cold.totalHeight);
  assert.equal(warm.maxScrollOffset, cold.maxScrollOffset);
  assert.notDeepEqual(rowTexts(warm), rowTexts(first), "the appended message is visible");
});

test("replacing a message in place falls back to a full projection", () => {
  const messages = transcript(20);
  const cache = new MessageHeightCache();
  selectMessageViewport({ ...base, messages, cache });

  const replaced = messages.slice();
  replaced[3] = { kind: "assistant", id: "a3", text: "rewritten history body" } as ChatMessage;
  const warm = selectMessageViewport({ ...base, messages: replaced, cache });
  const cold = selectMessageViewport({ ...base, messages: replaced, cache: new MessageHeightCache() });

  assert.deepEqual(rowTexts(warm), rowTexts(cold));
  assert.equal(warm.totalHeight, cold.totalHeight);
});

test("a later window start still projects the missing head", () => {
  const messages = transcript(30);
  const cache = new MessageHeightCache();
  selectMessageViewport({ ...base, messages, cache });

  const appended = [...messages, { kind: "assistant", id: "tail", text: "tail" } as ChatMessage];
  const warm = selectMessageViewport({ ...base, messages: appended, cache, historyStartIndex: 10 });
  const cold = selectMessageViewport({
    ...base,
    messages: appended,
    cache: new MessageHeightCache(),
    historyStartIndex: 10,
  });

  assert.deepEqual(rowTexts(warm), rowTexts(cold));
  assert.equal(warm.totalHeight, cold.totalHeight);
});

test("a tool overlay update does not reuse stale card rows", () => {
  const messages = [
    { kind: "tool_call", id: "t1", name: "bash", args: "", rawArgs: { command: "echo hi" }, status: "running", startedAt: 0 },
  ] as ChatMessage[];
  const cache = new MessageHeightCache();
  const running = { t1: messages[0]! as Extract<ChatMessage, { kind: "tool_call" }> };
  selectMessageViewport({ ...base, messages, cache, toolById: running, toolRevision: 1 });

  const done = {
    ...running.t1,
    status: "done" as const,
    result: "finished output",
  };
  const appended = [...messages, { kind: "user", id: "next", text: "next" } as ChatMessage];
  const warm = selectMessageViewport({
    ...base,
    messages: appended,
    cache,
    toolById: { t1: done },
    toolRevision: 2,
  });
  const cold = selectMessageViewport({
    ...base,
    messages: appended,
    cache: new MessageHeightCache(),
    toolById: { t1: done },
    toolRevision: 2,
  });

  assert.deepEqual(rowTexts(warm), rowTexts(cold));
  assert.ok(rowTexts(warm).some((text) => text.includes("finished output")), "updated tool output is painted");
});

test("switching back to a previous width reuses the cached row variant", () => {
  const cache = new MessageHeightCache();
  const message = { kind: "assistant", id: "a", text: "line ".repeat(200) } as ChatMessage;
  const narrow = cache.get(message, 0, { width: 60, thinkingMode: "summary", expanded: false });
  const wide = cache.get(message, 0, { width: 120, thinkingMode: "summary", expanded: false });
  const narrowAgain = cache.get(message, 0, { width: 60, thinkingMode: "summary", expanded: false });

  assert.notEqual(narrow.rows, wide.rows, "different widths project different rows");
  assert.equal(narrowAgain.rows, narrow.rows, "the first variant is still cached");
});

test("a 2k-message session only projects appended messages, not the whole transcript", () => {
  const cache = new MessageHeightCache();
  let messages = transcript(2_000);
  selectMessageViewport({ ...base, messages, cache });
  const initial = cache.getCacheStats();

  for (let index = 0; index < 50; index++) {
    messages = [...messages, { kind: "user", id: `append-${index}`, text: `append ${index}` } as ChatMessage];
    selectMessageViewport({ ...base, messages, cache });
  }

  const stats = cache.getCacheStats();
  assert.ok(
    stats.misses - initial.misses <= 50,
    `expected at most one cold projection per append, got ${stats.misses - initial.misses}`,
  );
});
