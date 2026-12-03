import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compactHistory, estimateContextTokens, estimateTextTokens } from "../src/context.ts";
import type { AgentMessage } from "../src/types.ts";

describe("context compaction", () => {
  it("estimates mixed text and multimodal content conservatively", () => {
    assert.ok(estimateTextTokens("中文") > estimateTextTokens("abcd"));
    assert.ok(estimateContextTokens([{ role: "user", content: "hello" }]) > 0);
  });

  it("counts Claude thinking blocks toward the context budget", () => {
    const withoutThinking = estimateContextTokens([
      { role: "assistant", content: "I'll read it." },
    ]);
    const withThinking = estimateContextTokens([
      {
        role: "assistant",
        content: "I'll read it.",
        thinking: [
          {
            type: "thinking",
            thinking: "need to inspect a very long file before answering",
            thinkingSignature: "sig_abc",
          },
        ],
      },
    ]);
    assert.ok(withThinking > withoutThinking);
  });

  it("keeps system and recent messages while summarizing older context", () => {
    const history: AgentMessage[] = [
      { role: "system", content: "system" },
      ...Array.from({ length: 8 }, (_, index) => ({
        role: "user" as const,
        content: `old message ${index} ${"x".repeat(30)}`,
      })),
      { role: "user", content: "latest" },
      { role: "assistant", content: "latest answer" },
    ];
    const compacted = compactHistory(history, { maxChars: 120, keepRecentMessages: 2 });
    assert.equal(compacted[0]?.role, "system");
    assert.match(compacted[1]?.role === "system" ? compacted[1].content : "", /Conversation summary/);
    assert.match(JSON.stringify(compacted), /old message 0/);
    assert.match(JSON.stringify(compacted), /latest answer/);
    assert.ok(compacted.length < history.length);
  });

  it("keeps an assistant tool call paired with its tool result", () => {
    const history: AgentMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "old" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read", arguments: {} }] },
      { role: "tool", toolCallId: "call-1", name: "read", content: "old result" },
      { role: "user", content: "latest" },
      { role: "assistant", content: "latest answer" },
    ];
    const compacted = compactHistory(history, { maxTokens: 10, keepRecentMessages: 3 });
    const calls = compacted
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.role === "assistant" ? message.toolCalls ?? [] : []);
    const results = compacted
      .filter((message) => message.role === "tool")
      .map((message) => message.role === "tool" ? message.toolCallId : "");
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => results.includes(call.id)));
  });

  it("rolls an existing summary forward without duplicating or losing the first goal", () => {
    const firstHistory: AgentMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "first goal: preserve this requirement" },
      ...Array.from({ length: 8 }, (_, index) => ({
        role: "assistant" as const,
        content: `first pass ${index} ${"x".repeat(60)}`,
      })),
    ];
    const firstCompaction = compactHistory(firstHistory, { maxTokens: 120, keepRecentMessages: 2 });
    const secondHistory: AgentMessage[] = [
      ...firstCompaction,
      ...Array.from({ length: 6 }, (_, index) => ({
        role: "user" as const,
        content: `second pass ${index} ${"y".repeat(60)}`,
      })),
    ];
    const secondCompaction = compactHistory(secondHistory, { maxTokens: 120, keepRecentMessages: 2 });
    const summaries = secondCompaction.filter((message) =>
      message.role === "system" && message.content.includes("Conversation summary"));

    assert.equal(summaries.length, 1);
    assert.match(summaries[0]?.role === "system" ? summaries[0].content : "", /first goal/);
    assert.match(JSON.stringify(secondCompaction), /second pass 5/);
  });

  it("caches per-message token estimates without changing results", () => {
    const history: AgentMessage[] = Array.from({ length: 50 }, (_, index): AgentMessage => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `message ${index} ${"内容".repeat(20)}`,
    }));
    // First call populates the WeakMap cache; the second must return exactly
    // the same total with only cache hits (same object identities).
    const first = estimateContextTokens(history);
    const second = estimateContextTokens(history);
    assert.equal(second, first);
    assert.ok(first > 0);

    // A brand-new array sharing the same message objects also hits the cache.
    const reordered = [...history].reverse();
    assert.equal(estimateContextTokens(reordered), first);
  });
});
