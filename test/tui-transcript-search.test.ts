// In-app transcript search (`/search`).
//
// The alternate layout has no terminal scrollback, so this is the only way to
// locate text in the conversation. The pure module owns parsing, matching,
// snippet shaping, and scroll-offset math; the command layer only dispatches.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage } from "../src/tui/state.ts";
import {
  formatTranscriptSearchNotice,
  isBareTranscriptSearchCommand,
  parseTranscriptSearchCommand,
  planTranscriptSearch,
  resolveSearchScrollTarget,
  searchTranscript,
  TRANSCRIPT_SEARCH_NOTICE_TITLE,
} from "../src/tui/transcript-search.ts";
import {
  estimateViewportContentHeight,
  MessageHeightCache,
  resolveViewportWindow,
  selectMessageViewport,
} from "../src/tui/message-viewport.ts";
import { createInitialState, tuiReducer, type TuiState } from "../src/tui/state.ts";

function user(text: string): ChatMessage {
  return { kind: "user", text };
}

function assistant(text: string): ChatMessage {
  return { kind: "assistant", text };
}

describe("parseTranscriptSearchCommand", () => {
  it("accepts a query with spaces and preserves its case", () => {
    assert.deepEqual(parseTranscriptSearchCommand("/search failing Test"), { query: "failing Test" });
  });

  it("is case-insensitive on the command name", () => {
    assert.deepEqual(parseTranscriptSearchCommand("/SEARCH needle"), { query: "needle" });
  });

  it("rejects an empty query and unrelated commands", () => {
    assert.equal(parseTranscriptSearchCommand("/search"), undefined);
    assert.equal(parseTranscriptSearchCommand("/search   "), undefined);
    assert.equal(parseTranscriptSearchCommand("/find *.ts"), undefined);
    assert.equal(parseTranscriptSearchCommand("/searching text"), undefined);
  });

  it("detects the bare form so the caller can print usage", () => {
    assert.equal(isBareTranscriptSearchCommand("/search"), true);
    assert.equal(isBareTranscriptSearchCommand("/search   "), true);
    assert.equal(isBareTranscriptSearchCommand("/search text"), false);
  });
});

describe("searchTranscript", () => {
  it("matches across message kinds, case-insensitively", () => {
    const messages: ChatMessage[] = [
      user("Please FIX the parser"),
      assistant("The parser now handles fences."),
      { kind: "notice", title: "Build", text: "build failed in parser.ts" },
      { kind: "error", text: "ParserError: unexpected token" },
      { kind: "tool_call", id: "t1", name: "grep", args: '{"pattern":"parser"}', rawArgs: {}, status: "done", startedAt: 1, result: "src/parser.ts" },
      { kind: "subagent_call", id: "s1", task: "audit parser", depth: 1, status: "done", innerEvents: [], toolCallCount: 0, startedAt: 1, expanded: false },
    ];
    const matches = searchTranscript(messages, "parser");
    assert.deepEqual(matches.map((match) => match.index), [0, 1, 2, 3, 4, 5]);
    assert.ok(matches.every((match) => match.snippet.toLowerCase().includes("parser")));
  });

  it("treats regex metacharacters as literal text", () => {
    const messages: ChatMessage[] = [
      assistant("cost is $5 (approx.)"),
      assistant("cost is 5 dollars"),
    ];
    assert.equal(searchTranscript(messages, "$5 (").length, 1);
    assert.equal(searchTranscript(messages, ".*").length, 0);
  });

  it("contributes at most one match per message and truncates long snippets", () => {
    const long = `${"x".repeat(200)}NEEDLE${"y".repeat(200)}`;
    const messages: ChatMessage[] = [assistant(long)];
    const matches = searchTranscript(messages, "needle");
    assert.equal(matches.length, 1);
    const snippet = matches[0]!.snippet;
    assert.ok(snippet.length < long.length);
    assert.ok(snippet.includes("[NEEDLE]"));
    assert.ok(snippet.startsWith("…"));
    assert.ok(snippet.endsWith("…"));
  });

  it("returns nothing for an empty query", () => {
    assert.deepEqual(searchTranscript([assistant("text")], "   "), []);
  });
});

describe("resolveSearchScrollTarget", () => {
  const messages: ChatMessage[] = [];
  for (let index = 0; index < 40; index += 1) {
    messages.push(user(`question ${index}`));
    messages.push(assistant(`answer ${index} ${"word ".repeat(20)}`));
  }

  it("scrolls an early match into view", () => {
    const offset = resolveSearchScrollTarget({
      messages,
      matchIndex: 2,
      width: 100,
      availableHeight: 20,
      thinkingMode: "summary",
      cache: new MessageHeightCache(),
    });
    assert.ok(offset !== undefined);
    assert.ok(offset! > 0, "an early match needs a non-zero offset from the bottom");
  });

  it("returns zero for a message already at the bottom", () => {
    const offset = resolveSearchScrollTarget({
      messages,
      matchIndex: messages.length - 1,
      width: 100,
      availableHeight: 20,
      thinkingMode: "summary",
      cache: new MessageHeightCache(),
    });
    assert.equal(offset, 0);
  });

  it("refuses to guess without usable geometry", () => {
    const base = {
      messages,
      matchIndex: 4,
      width: 100,
      availableHeight: 20,
      thinkingMode: "summary" as const,
    };
    assert.equal(resolveSearchScrollTarget({ ...base, width: 0 }), undefined);
    assert.equal(resolveSearchScrollTarget({ ...base, availableHeight: 0 }), undefined);
    assert.equal(resolveSearchScrollTarget({ ...base, matchIndex: -1 }), undefined);
    assert.equal(resolveSearchScrollTarget({ ...base, matchIndex: messages.length }), undefined);
  });

  it("returns undefined when the match was trimmed out of the window", () => {
    const offset = resolveSearchScrollTarget({
      messages,
      matchIndex: 0,
      width: 100,
      availableHeight: 20,
      thinkingMode: "summary",
      historyStartIndex: 10,
    });
    assert.equal(offset, undefined);
  });
});

describe("formatTranscriptSearchNotice", () => {
  it("reports the in-memory boundary when nothing matches", () => {
    const text = formatTranscriptSearchNotice([], "missing");
    assert.ok(text.includes('No matches in the in-memory transcript for "missing".'));
    assert.ok(text.includes("bounded history window"));
  });

  it("lists matches with index, kind, and snippet", () => {
    const matches = searchTranscript([user("alpha"), assistant("beta alpha")], "alpha");
    const text = formatTranscriptSearchNotice(matches, "alpha");
    assert.ok(text.includes('2 matches for "alpha"'));
    assert.ok(text.includes("#0 [user]"));
    assert.ok(text.includes("#1 [assistant]"));
  });
});

/**
 * Reproduce the real update sequence for a `/search` submit:
 * plan -> ADD_NOTICE -> SCROLL_TO(explicit) -> SET_MAX_SCROLL_OFFSET ->
 * growth compensation. The compensation must not fire for an explicit jump.
 */
function applySearchPlan(state: TuiState, plan: ReturnType<typeof planTranscriptSearch>): TuiState {
  let next = tuiReducer(state, {
    type: "ADD_NOTICE",
    title: TRANSCRIPT_SEARCH_NOTICE_TITLE,
    text: plan.noticeText,
  });
  if (plan.offset !== undefined) {
    next = tuiReducer(next, { type: "SCROLL_TO", offset: plan.offset, intent: "explicit" });
  }
  const contentHeight = estimateViewportContentHeight({
    messages: next.messages,
    streamingText: next.streamingText,
    streamingReasoning: next.streamingReasoning,
    busy: next.busy,
    thinkingMode: next.thinkingMode,
    expandedThinking: next.expandedThinking,
    width: SEARCH_WIDTH,
    maxMessages: Number.MAX_SAFE_INTEGER,
    historyStartIndex: 0,
  });
  next = tuiReducer(next, {
    type: "SET_MAX_SCROLL_OFFSET",
    offset: Math.max(0, contentHeight - Math.max(1, SEARCH_FEED_HEIGHT - 1)),
    ...(next.explicitScrollIntent ? { explicitIntent: true } : {}),
  });
  if (next.explicitScrollIntent) {
    next = tuiReducer(next, { type: "CLEAR_EXPLICIT_SCROLL_INTENT" });
  }
  return next;
}

function visibleMessageIndices(state: TuiState, offset: number): number[] {
  const viewport = selectMessageViewport({
    messages: state.messages,
    streamingText: "",
    streamingReasoning: "",
    busy: false,
    thinkingMode: state.thinkingMode,
    expandedThinking: [],
    scrollOffset: offset,
    availableHeight: SEARCH_FEED_HEIGHT,
    width: SEARCH_WIDTH,
    maxMessages: Number.MAX_SAFE_INTEGER,
    historyStartIndex: 0,
  });
  return viewport.items
    .filter((item): item is Extract<typeof item, { kind: "message" }> => item.kind === "message")
    .map((item) => item.index);
}

const SEARCH_WIDTH = 80;
const SEARCH_FEED_HEIGHT = 20;

describe("resolveViewportWindow", () => {
  it("reserves two hint rows for a mid-transcript window", () => {
    // Both the "N lines above" and "N lines below" hints are visible here, so
    // only `height - 2` rows carry content. Search used to assume `height - 1`,
    // which landed a target one row low.
    const window = resolveViewportWindow({
      heightBudget: 20,
      totalHeight: 100,
      scrollOffset: 40,
      showHistoryHints: true,
    });
    assert.equal(window.endRow, 60);
    assert.equal(window.dataHeight, 18);
    assert.equal(window.startRow, 42);
  });

  it("reserves the above hint even at the very bottom", () => {
    // A 20-row budget over 100 rows cannot show everything, so the above hint
    // is present at offset 0 too: the window is 19 content rows, not 20.
    const window = resolveViewportWindow({
      heightBudget: 20,
      totalHeight: 100,
      scrollOffset: 0,
      showHistoryHints: true,
    });
    assert.equal(window.startRow, 81);
    assert.equal(window.dataHeight, 19);
  });

  it("agrees with the viewport's own slice", () => {
    // The search jump is only correct if this helper matches what
    // `selectMessageViewport` actually paints.
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, i) => assistant(`line ${i}`));
    const totalHeight = estimateViewportContentHeight({
      messages,
      streamingText: "",
      streamingReasoning: "",
      busy: false,
      thinkingMode: "summary",
      expandedThinking: [],
      width: SEARCH_WIDTH,
      maxMessages: Number.MAX_SAFE_INTEGER,
      historyStartIndex: 0,
    });
    for (const scrollOffset of [0, 5, 17, totalHeight]) {
      const window = resolveViewportWindow({ heightBudget: 20, totalHeight, scrollOffset });
      const viewport = selectMessageViewport({
        messages,
        streamingText: "",
        streamingReasoning: "",
        busy: false,
        thinkingMode: "summary",
        expandedThinking: [],
        scrollOffset,
        availableHeight: 20,
        width: SEARCH_WIDTH,
        maxMessages: Number.MAX_SAFE_INTEGER,
        historyStartIndex: 0,
      });
      assert.equal(viewport.hiddenAbove, window.startRow, `hiddenAbove @${scrollOffset}`);
      assert.equal(viewport.hiddenBelow, totalHeight - window.endRow, `hiddenBelow @${scrollOffset}`);
    }
  });
});

function longConversation(turns: number, offloadThreshold = 0): TuiState {
  let state = createInitialState("search-model", "alternate");
  state = { ...state, transcriptOffloadThreshold: offloadThreshold };
  for (let turn = 0; turn < turns; turn += 1) {
    state = tuiReducer(state, { type: "USER_MESSAGE", text: `question ${turn}` });
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: `answer ${turn}\n${"line ".repeat(6)}` },
      },
    });
  }
  return state;
}

function searchState(state: TuiState, query: string) {
  return planTranscriptSearch({
    state,
    query,
    width: SEARCH_WIDTH,
    availableHeight: SEARCH_FEED_HEIGHT,
    thinkingMode: state.thinkingMode,
  });
}

describe("search scroll targeting against the published transcript", () => {
  it("keeps an early unique match visible after the notice is appended", () => {
    const state = longConversation(60);
    const plan = searchState(state, "answer 10");
    assert.equal(plan.matches.length, 1);
    const published = applySearchPlan(state, plan);

    const targetIndex = published.messages.findIndex((message) => message === plan.matches[0]!.message);
    assert.ok(targetIndex >= 0, "target survives the notice append");
    const visible = visibleMessageIndices(published, published.scrollOffset);
    assert.ok(
      visible.includes(targetIndex),
      `target #${targetIndex} must be in view, saw [${visible[0]}..${visible.at(-1)}]`,
    );
  });

  it("reaches the very first message even though the live max offset is stale", () => {
    // The notice adds rows, so the planned offset (286) is beyond the max
    // measured before the notice (283). An explicit jump must not clamp
    // against that stale range, or the top message stays just out of view.
    const state = longConversation(60);
    const measured = tuiReducer(state, {
      type: "SET_MAX_SCROLL_OFFSET",
      offset: Math.max(0, estimateViewportContentHeight({
        messages: state.messages,
        streamingText: "",
        streamingReasoning: "",
        busy: false,
        thinkingMode: state.thinkingMode,
        expandedThinking: [],
        width: SEARCH_WIDTH,
        maxMessages: Number.MAX_SAFE_INTEGER,
        historyStartIndex: 0,
      }) - Math.max(1, SEARCH_FEED_HEIGHT - 1)),
    });
    const plan = searchState(measured, "question 0");
    assert.equal(plan.matches.length, 1);
    assert.ok(
      plan.offset! > measured.maxScrollOffset!,
      "the planned offset must exceed the pre-notice maximum",
    );

    const published = applySearchPlan(measured, plan);
    assert.equal(published.scrollOffset, plan.offset, "the stale range must not clamp the jump");
    assert.ok(visibleMessageIndices(published, published.scrollOffset).includes(0));
  });

  it("keeps a unique match visible when the notice triggers the transcript prune", () => {
    // The notice is the message that crosses the offload threshold, so the
    // target index shifts. Planning against the pre-notice array would scroll
    // to the wrong rows here.
    const state = longConversation(120, 61);
    const plan = searchState(state, "answer 110");
    assert.equal(plan.matches.length, 1);
    const published = applySearchPlan(state, plan);

    // `offloadTranscript` keeps the origin prompt plus the newest `threshold`
    // entries, so a trimmed window is at most threshold + 1 messages.
    assert.ok(published.messages.length <= 62, "notice append pruned the window");
    const targetIndex = published.messages.findIndex((message) => message === plan.matches[0]!.message);
    assert.ok(targetIndex >= 0, "target remains in the pruned window");
    assert.equal(plan.targetIndex, targetIndex, "plan reports the post-prune index");
    assert.notEqual(targetIndex, plan.matches[0]!.index, "the prune really shifted the target index");
    const visible = visibleMessageIndices(published, published.scrollOffset);
    assert.ok(
      visible.includes(targetIndex),
      `pruned target #${targetIndex} must be in view, saw [${visible[0]}..${visible.at(-1)}]`,
    );
  });

  it("does not over-scroll past the bottom for a match in the last message", () => {
    const state = longConversation(40);
    const plan = searchState(state, "answer 39");
    assert.equal(plan.matches.length, 1);
    assert.equal(plan.offset, 0, "the newest message is already at the bottom");
    const published = applySearchPlan(state, plan);
    assert.equal(published.scrollOffset, 0);
    assert.ok(
      (published.maxScrollOffset ?? 0) >= 0,
      "max offset stays a valid non-negative range",
    );
    const targetIndex = published.messages.length - 1;
    assert.ok(visibleMessageIndices(published, published.scrollOffset).includes(targetIndex));
  });

  it("plans no scroll for several matches and still reports them", () => {
    const state = longConversation(20);
    const plan = searchState(state, "answer");
    assert.ok(plan.matches.length > 1);
    assert.equal(plan.offset, undefined);
    assert.equal(plan.targetIndex, undefined);
  });

  it("clears the explicit intent after the jump so later growth compensates again", () => {
    const state = longConversation(30);
    const plan = searchState(state, "answer 5");
    const published = applySearchPlan(state, plan);
    assert.equal(published.explicitScrollIntent, undefined);

    const scrolled = tuiReducer(published, { type: "SCROLL_BY", delta: 1 });
    assert.equal(scrolled.explicitScrollIntent, undefined);
    assert.equal(scrolled.scrollOffset, published.scrollOffset + 1);
  });
});

describe("search targeting with a sealed prefix (document / inline)", () => {
  const SEALED_WIDTH = 80;
  const SEALED_FEED_HEIGHT = 20;

  function documentConversation(turns: number): TuiState {
    let state = createInitialState("search-model", "document");
    for (let turn = 0; turn < turns; turn += 1) {
      state = tuiReducer(state, { type: "USER_MESSAGE", text: `question ${turn}` });
      state = tuiReducer(state, {
        type: "LOOP_EVENT",
        event: {
          type: "assistant",
          message: { role: "assistant", content: `answer ${turn}\n${"line ".repeat(8)}` },
        },
      });
    }
    return state;
  }

  function planFor(state: TuiState, query: string, historyStartIndex: number) {
    return planTranscriptSearch({
      state,
      query,
      width: SEALED_WIDTH,
      availableHeight: SEALED_FEED_HEIGHT,
      thinkingMode: state.thinkingMode,
      historyStartIndex,
    });
  }

  it("does not fake a scroll target for a match that already sealed into scrollback", () => {
    const state = documentConversation(60);
    const sealedCount = state.messages.length - 4;
    const plan = planFor(state, "answer 10", sealedCount);

    assert.equal(plan.matches.length, 1);
    assert.ok(plan.matches[0]!.index < sealedCount, "the match is inside the sealed prefix");
    assert.equal(plan.targetInScrollback, true);
    assert.equal(plan.offset, undefined, "sealed rows are not addressable by the dynamic frame");
    assert.ok(
      plan.noticeText.includes("in terminal scrollback"),
      "the notice must point at the terminal instead of pretending to jump",
    );
  });

  it("keeps an unsealed match visible after applying the planned offset", () => {
    const state = documentConversation(60);
    const sealedCount = state.messages.length - 20;
    const plan = planFor(state, "answer 55", sealedCount);

    assert.equal(plan.matches.length, 1);
    assert.ok(plan.matches[0]!.index >= sealedCount, "the match is inside the live tail");
    assert.equal(plan.targetInScrollback, undefined);
    assert.notEqual(plan.offset, undefined);

    let published = tuiReducer(state, {
      type: "ADD_NOTICE",
      title: TRANSCRIPT_SEARCH_NOTICE_TITLE,
      text: plan.noticeText,
    });
    published = tuiReducer(published, {
      type: "SCROLL_TO",
      offset: plan.offset!,
      intent: "explicit",
    });

    const viewport = selectMessageViewport({
      messages: published.messages,
      streamingText: "",
      streamingReasoning: "",
      busy: false,
      thinkingMode: published.thinkingMode,
      expandedThinking: [],
      scrollOffset: published.scrollOffset,
      availableHeight: SEALED_FEED_HEIGHT,
      width: SEALED_WIDTH,
      maxMessages: Number.MAX_SAFE_INTEGER,
      historyStartIndex: sealedCount,
      showHistoryHints: false,
    });
    const visible = viewport.items
      .filter((item): item is Extract<typeof item, { kind: "message" }> => item.kind === "message")
      .map((item) => item.index);
    assert.ok(
      visible.includes(plan.targetIndex!),
      `target #${plan.targetIndex} must be in the live frame, saw [${visible[0]}..${visible.at(-1)}]`,
    );
  });

  it("keeps the alternate behavior when there is no sealed prefix", () => {
    const state = longConversation(60);
    const plan = searchState(state, "answer 10");
    assert.equal(plan.matches.length, 1);
    assert.equal(plan.targetInScrollback, undefined);
    assert.notEqual(plan.offset, undefined);

    const published = applySearchPlan(state, plan);
    const targetIndex = published.messages.findIndex((message) => message === plan.matches[0]!.message);
    assert.ok(visibleMessageIndices(published, published.scrollOffset).includes(targetIndex));
  });
});
