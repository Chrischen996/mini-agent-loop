import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendBufferedLine,
  formatNoticeText,
  groupBufferedLines,
  MAX_NOTICE_CHARS,
  MAX_NOTICE_LINES,
} from "../src/tui/features/diagnostics/notice-batch.ts";

describe("diagnostics notice batching", () => {
  it("keeps the newest lines and reports the cap", () => {
    const buffer: Array<{ agentId: string; line: string }> = [];
    for (let index = 0; index < MAX_NOTICE_LINES + 3; index += 1) {
      appendBufferedLine(buffer, { agentId: "a", line: `line-${index}` });
    }
    assert.equal(buffer.length, MAX_NOTICE_LINES);
    assert.equal(buffer[0]?.line, "line-3", "oldest lines are dropped first");
  });

  it("returns dropped entries so each drop is charged to its own owner", () => {
    const buffer = [{ agentId: "a", line: "a1" }];
    const removed = appendBufferedLine(buffer, { agentId: "b", line: "b1" }, 1);
    assert.deepEqual(removed, [{ agentId: "a", line: "a1" }]);
  });

  it("marks omitted lines and truncates long bodies", () => {
    assert.equal(formatNoticeText(["a", "b"], 3), "a\nb\n… (3 earlier lines omitted)");
    assert.equal(formatNoticeText(["a"], 1), "a\n… (1 earlier line omitted)");
    const long = formatNoticeText(["x".repeat(MAX_NOTICE_CHARS + 10)], 0);
    assert.match(long, /truncated/);
    assert.ok(long.length < MAX_NOTICE_CHARS + 40);
  });

  it("groups a buffer spanning a session switch per owner", () => {
    const drafts = groupBufferedLines([
      { agentId: "main", line: "one" },
      { agentId: "main", line: "two" },
      { agentId: "agent-2", line: "three" },
    ]);
    assert.deepEqual(drafts, [
      { agentId: "main", text: "one\ntwo" },
      { agentId: "agent-2", text: "three" },
    ]);
  });

  it("carries each owner's dropped count into its own draft", () => {
    const drafts = groupBufferedLines(
      [{ agentId: "main", line: "kept" }, { agentId: "agent-2", line: "other" }],
      new Map([["main", 2]]),
    );
    assert.equal(drafts[0]?.text, "kept\n… (2 earlier lines omitted)");
    assert.equal(drafts[1]?.text, "other");
  });
});
