import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assistantSealOverlap,
  assistantSealRemainingRows,
  computeCommitBoundary,
  rowCountledCommitted,
  rowTexts,
  collectResizeRefreshRows,
} from "../src/tui/stream-commit.ts";
import { selectMessageViewport, streamingAssistantRows } from "../src/tui/message-viewport.ts";
import { messagePhysicalRows } from "../src/tui/message-rows.ts";
import { IncrementalTerminalRenderer } from "../src/tui/incremental-renderer.ts";
import { resolveTuiLayoutMode } from "../src/tui/layout-mode.ts";
import { headerStaticText } from "../src/tui/components/Header.tsx";

function sizedSink(rows: number, columns = 40) {
  const writes: string[] = [];
  const target = {
    rows,
    columns,
    write(value: string) {
      writes.push(value);
      return true;
    },
  };
  return { writes, target };
}

describe("computeCommitBoundary (document layout stream commits)", () => {
  it("commits completed lines and holds the growing last line", () => {
    assert.equal(computeCommitBoundary(""), 0);
    assert.equal(computeCommitBoundary("Hello wor"), 0);
    assert.equal(computeCommitBoundary("Hello world\nsecond paragraph grow"), "Hello world\n".length);
  });

  it("commits every closed line up to the unterminated tail", () => {
    const text = "para one\nstill one\n\npara two ta";
    assert.equal(computeCommitBoundary(text), "para one\nstill one\n\n".length);
  });

  it("commits fenced code lines as they complete (stable gutter rows)", () => {
    const text = "intro\n\n```\nconst x = 1\n";
    assert.equal(computeCommitBoundary(text), text.length);
  });

  it("commits blank lines inside a fence", () => {
    const text = "```\n\nstill code\n";
    assert.equal(computeCommitBoundary(text), text.length);
  });

  it("holds back an open table until a following line closes it", () => {
    const held = "| a | b |\n| - | - |\n| 1 | 2 |\n";
    assert.equal(computeCommitBoundary(held), 0);
    const closedByBlank = "| a | b |\n| - | - |\n| 1 | 2 |\n\nafter\n";
    assert.equal(computeCommitBoundary(closedByBlank), closedByBlank.length);
    const closedByLine = "| a | b |\n| - | - |\n| 1 | 2 |\nplain tail";
    assert.equal(computeCommitBoundary(closedByLine), "| a | b |\n| - | - |\n| 1 | 2 |\n".length);
  });

  it("does not mistake pipe lines inside a fence for a table", () => {
    const text = "```\n| not | a table |\n```\n";
    assert.equal(computeCommitBoundary(text), text.length);
  });
});

describe("rowCountledCommitted (seal dedup)", () => {
  it("finds the longest common row prefix", () => {
    assert.equal(rowCountledCommitted(["a", "b", "c"], ["a", "b"]), 2);
    assert.equal(rowCountledCommitted(["a", "b"], ["x", "b", "a"]), 0);
    assert.equal(rowCountledCommitted([], ["a"]), 0);
  });
});

describe("assistantSealOverlap (reasoning-prefixed seal dedup)", () => {
  it("skips finalized thinking rows before comparing streamed body rows", () => {
    const rows = [
      { key: "message-0-thinking-header", text: "∴ Thinking…" },
      { key: "message-0-think-1", text: "The user asked for identity." },
      { key: "message-0-md-0", text: "I am mini-agent." },
      { key: "message-0-md-1", text: "How can I help?" },
    ];
    assert.equal(assistantSealOverlap(rows, ["I am mini-agent.", "How can I help?"]), 2);
  });
});

describe("assistantSealRemainingRows (thinking-aligned seal dedup)", () => {
  it("keeps thinking rows and drops only the committed body rows", () => {
    const rows = [
      { key: "message-0-gap", text: "" },
      { key: "message-0-thinking-header", text: "∴ Thinking…" },
      { key: "message-0-think-0-md-0-0", text: "The user asked for a plan." },
      { key: "message-0-md-0", text: "I am mini-agent." },
      { key: "message-0-md-1", text: "How can I help?" },
    ];
    const committed = ["", "I am mini-agent.", "How can I help?"];
    assert.deepEqual(
      assistantSealRemainingRows(rows, committed).map((row) => row.text),
      ["∴ Thinking…", "The user asked for a plan."],
      "the burst keeps the thinking block and omits the committed body");
  });

  it("emits nothing when the whole body was committed and there is no thinking", () => {
    const rows = [
      { key: "message-0-gap", text: "" },
      { key: "message-0-md-0", text: "line one" },
      { key: "message-0-md-1", text: "line two" },
    ];
    assert.deepEqual(assistantSealRemainingRows(rows, ["", "line one", "line two"]), []);
  });

  it("keeps the full sequence when nothing was committed", () => {
    const rows = [
      { key: "message-0-gap", text: "" },
      { key: "message-0-md-0", text: "line one" },
    ];
    assert.deepEqual(assistantSealRemainingRows(rows, []).map((row) => row.text), ["", "line one"]);
  });
});

describe("streamingAssistantRows projection", () => {
  it("is prefix-stable: rows for a committed prefix are a prefix of the full rows", () => {
    const full = "First paragraph line that wraps around the feed width to prove wrapping\n\nSecond paragraph still growing he";
    const boundary = computeCommitBoundary(full);
    const width = 40;
    const prefix = streamingAssistantRows(full.slice(0, boundary), { width, thinkingMode: "hidden" });
    const all = streamingAssistantRows(full, { width, thinkingMode: "hidden" });
    const prefixTexts = rowTexts(prefix);
    assert.deepEqual(rowTexts(all).slice(0, prefixTexts.length), prefixTexts);
  });
});

describe("document layout viewport (committed streaming rows)", () => {
  const streamingText = "Alpha paragraph.\n\nBeta paragraph tail";

  it("live text block renders the full-markdown projection minus committed rows", () => {
    const width = 40;
    const all = streamingAssistantRows(streamingText, { width, thinkingMode: "hidden" });
    const committed = streamingAssistantRows(
      streamingText.slice(0, computeCommitBoundary(streamingText)),
      { width, thinkingMode: "hidden" },
    );
    const viewport = selectMessageViewport({
      messages: [],
      streamingText,
      streamingReasoning: "",
      busy: false,
      thinkingMode: "hidden",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 30,
      width,
      documentMode: true,
      committedStreamingRows: committed.length,
    });
    const textItem = viewport.items.find((item) => item.kind === "streaming_text");
    assert.ok(textItem && textItem.kind === "streaming_text");
    assert.deepEqual(rowTexts(textItem.rows), rowTexts(all.slice(committed.length)));
    assert.ok(textItem.rows.length < all.length, "committed rows are dropped from the frame");
  });

  it("non-document mode keeps the compact streaming preview", () => {
    const viewport = selectMessageViewport({
      messages: [],
      streamingText,
      streamingReasoning: "",
      busy: true,
      thinkingMode: "hidden",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 30,
      width: 40,
    });
    const textItem = viewport.items.find((item) => item.kind === "streaming_text");
    assert.ok(textItem && textItem.kind === "streaming_text");
    assert.ok(textItem.rows.some((row) => row.key.startsWith("streaming-text-")), "legacy preview keys");
  });

  it("keeps reasoning and the uncommitted tail after an un-sealable subagent entry", () => {
    const rows = messagePhysicalRows({
      kind: "assistant",
      text: "first line\nsecond line\nopen tail",
      reasoning: "plan",
    }, 0, { width: 80, thinkingMode: "summary", expanded: false, focused: false });
    const committed = rowTexts(streamingAssistantRows("first line\nsecond line", {
      width: 80,
      thinkingMode: "summary",
    }));
    const viewport = selectMessageViewport({
      messages: [],
      streamingText: "first line\nsecond line\nopen tail",
      streamingReasoning: "plan",
      busy: true,
      thinkingMode: "summary",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 10,
      width: 80,
      documentMode: true,
      committedStreamingRows: 3,
      sealedAssistantRows: rows,
      committedAssistantTexts: committed,
    });
    const textItem = viewport.items.find((item) => item.kind === "streaming_text");
    assert.ok(textItem && textItem.kind === "streaming_text");
    assert.deepEqual(
      textItem.rows.map((row) => row.text),
      ["∴ Thinking…", "plan", "open tail"],
    );
  });

  it("keeps a full unsealed assistant when no streamed rows were committed", () => {
    const rows = messagePhysicalRows({
      kind: "assistant",
      text: "answer",
      reasoning: "plan",
    }, 0, { width: 40, thinkingMode: "summary", expanded: false, focused: false });
    const viewport = selectMessageViewport({
      messages: [],
      streamingText: "answer",
      streamingReasoning: "plan",
      busy: true,
      thinkingMode: "summary",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 10,
      width: 40,
      documentMode: true,
      committedStreamingRows: 0,
      sealedAssistantRows: rows,
      committedAssistantTexts: [],
    });
    const textItem = viewport.items.find((item) => item.kind === "streaming_text");
    assert.ok(textItem && textItem.kind === "streaming_text");
    assert.deepEqual(textItem.rows.map((row) => row.text), rowTexts(rows));
  });

  it("keeps only reasoning when the complete assistant body was committed", () => {
    const rows = messagePhysicalRows({
      kind: "assistant",
      text: "answer\n",
      reasoning: "plan",
    }, 0, { width: 40, thinkingMode: "summary", expanded: false, focused: false });
    const committed = rowTexts(streamingAssistantRows("answer\n", {
      width: 40,
      thinkingMode: "summary",
    }));
    const viewport = selectMessageViewport({
      messages: [],
      streamingText: "answer\n",
      streamingReasoning: "plan",
      busy: true,
      thinkingMode: "summary",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 10,
      width: 40,
      documentMode: true,
      committedStreamingRows: committed.length,
      sealedAssistantRows: rows,
      committedAssistantTexts: committed,
    });
    const textItem = viewport.items.find((item) => item.kind === "streaming_text");
    assert.ok(textItem && textItem.kind === "streaming_text");
    assert.deepEqual(textItem.rows.map((row) => row.text), ["∴ Thinking…", "plan"]);
  });

  it("drops committed body rows from an unsealed assistant message in history", () => {
    const assistantMessage = {
      kind: "assistant" as const,
      text: "first line\nsecond line\nopen tail",
      reasoning: "plan",
    };
    const committed = rowTexts(streamingAssistantRows("first line\nsecond line", {
      width: 80,
      thinkingMode: "summary",
    }));
    const viewport = selectMessageViewport({
      messages: [assistantMessage],
      streamingText: "",
      streamingReasoning: "",
      busy: false,
      thinkingMode: "summary",
      expandedThinking: [],
      scrollOffset: 0,
      availableHeight: 10,
      width: 80,
      documentMode: true,
      historyStartIndex: 0,
      streamSealPendingIndex: 0,
      committedAssistantTexts: committed,
    });
    const messageItem = viewport.items.find((item) => item.kind === "message" && item.index === 0);
    assert.ok(messageItem && messageItem.kind === "message");
    assert.deepEqual(
      messageItem.rows.map((row) => row.text),
      ["", "∴ Thinking…", "plan", "open tail"],
    );
  });
});

describe("document layout renderer (flow pipeline)", () => {
  it("emits a safe burst at the frame anchor without blanking the frame", () => {
    const output = sizedSink(10);
    const renderer = new IncrementalTerminalRenderer(output.target as never, { mode: "document" });
    renderer.write("a\nb\nc");
    output.writes.length = 0;

    renderer.emitStaticBurst("hello\n");
    const painted = output.writes.join("");
    // A safe burst lands at the frame's current anchor (row 8 for a 3-line
    // frame on a 10-row screen) and overwrites only the committed content rows
    // — it erases no row, so the pinned chrome is never blanked.
    assert.match(painted, /\x1b\[8;1Hhello\n/, "the burst lands at the frame anchor");
    assert.doesNotMatch(painted, /\x1b\[2K/, "a safe burst erases no frame row (no blank gap)");
    assert.ok(!painted.includes("a"), "old frame content is not frozen into the burst");
    assert.ok(!painted.includes("c"), "old frame content is not frozen into the burst");
  });
});

describe("resolveTuiLayoutMode", () => {
  it("accepts document aliases and keeps alternate the default", () => {
    assert.equal(resolveTuiLayoutMode({}), "alternate");
    for (const raw of ["document", "doc", "flow", "INSERT"]) {
      assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: raw }), "document");
    }
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "alt" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "inline" }), "inline");
  });

describe("headerStaticText (document layout header burst)", () => {
  it("renders one ANSI line with brand, model and cwd", () => {
    const line = headerStaticText({ width: 80, modelName: "gpt-test", cwd: "/tmp/proj" });
    assert.ok(!line.includes("\n"), "single line");
    assert.ok(line.includes("mini-agent"));
    assert.ok(line.includes("gpt-test"));
    assert.ok(line.includes("/tmp/proj"));
    assert.ok(line.startsWith("\x1b[1;38;2;"), "bold brand segment opens with SGR");
    assert.ok(line.endsWith("\x1b[0m"), "self-contained reset");
  });

  it("omits missing model/cwd segments", () => {
    const line = headerStaticText({ width: 80 });
    assert.equal(line.split("\x1b[").length - 1, 2, "one segment: open + reset");

describe("collectResizeRefreshRows (gemini-style resize refresh)", () => {
  const rows = (prefix: string, n: number, textLen = 40) =>
    Array.from({ length: n }, (_, i) => ({ text: `${prefix}${i}x`.padEnd(textLen, "x") }));

  it("returns nothing for empty items", () => {
    assert.deepEqual(collectResizeRefreshRows([], { minRows: 10 }), []);
  });

  it("covers at least one screen even when the char budget is small", () => {
    const items = [{ rows: rows("r", 30) }];
    const window = collectResizeRefreshRows(items, { minRows: 10, maxChars: 10 });
    assert.ok(window.length >= 10, "one screen minimum wins over the budget");
  });

  it("keeps accumulating past one screen with short rows until the char budget", () => {
    const items = [{ rows: rows("s", 50, 5) }];
    const window = collectResizeRefreshRows(items, { minRows: 5, maxChars: 100 });
    assert.ok(window.length >= 20, "short rows need more lines to hit the budget");
    assert.ok(window.length < 50, "and it stops before the full history");
  });

  it("returns chronological order across items", () => {
    const items = [{ rows: rows("a", 2) }, { rows: rows("b", 2) }, { rows: rows("c", 2) }];
    const window = collectResizeRefreshRows(items, { minRows: 6, maxChars: 100_000 });
    assert.deepEqual(window.map((row) => row.text[0]), ["a", "a", "b", "b", "c", "c"]);
  });

  it("includes the newest item fully before any budget stop", () => {
    const items = [{ rows: rows("o", 3) }, { rows: rows("n", 40, 60) }];
    const window = collectResizeRefreshRows(items, { minRows: 5, maxChars: 100 });
    assert.equal(window[window.length - 1]!.text[0], "n");
    assert.ok(window.filter((row) => row.text[0] === "n").length >= 5);
  });
});

  });
});

});

