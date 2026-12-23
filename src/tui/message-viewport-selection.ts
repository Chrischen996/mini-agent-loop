import { resolveTranscriptMessage, type ChatMessage, type ThinkingDisplayMode } from "./state.ts";
import { messagePhysicalRows, streamingPhysicalRows, type PhysicalRow } from "./message-rows.ts";
import { assistantSealRemainingRows } from "./stream-commit.ts";
import type {
  ArrayBlocksEntry,
  DynamicChange,
  HistoryBlock,
  MessageHeightCache,
  ViewportItem,
  ViewportSelection,
} from "./message-viewport.ts";

export function streamingAssistantRows(
  streamingText: string,
  options: { width: number; thinkingMode: ThinkingDisplayMode; cache?: MessageHeightCache },
): PhysicalRow[] {
  if (options.cache) {
    return options.cache.getStreamingAssistantRows(streamingText, { width: options.width, thinkingMode: options.thinkingMode });
  }
  return messagePhysicalRows({ kind: "assistant", text: streamingText }, -1, {
    width: options.width,
    thinkingMode: options.thinkingMode,
    expanded: false,
    focused: false,
  });
}

/**
 * Document layout: drop the frozen body rows of the just-finalized streaming
 * message from its frame copy. The commit channel already printed
 * [gap, committed body rows...] into the terminal's native scrollback; while
 * the sealed prefix still stops at an un-sealable entry (a running
 * subagent card), the finalized message stays in the frame's transcript and
 * would re-render those rows. Thinking rows are never committed, so they and
 * the uncommitted tail remain visible.
 */
function applyStreamSealSlice(
  entry: ArrayBlocksEntry,
  options: Parameters<typeof buildBlocks>[0],
): { blocks: HistoryBlock[]; prefixHeights: number[]; totalHeight: number } | undefined {
  const index = options.streamSealPendingIndex;
  const committedTexts = options.committedAssistantTexts;
  if (index === undefined || !committedTexts || committedTexts.length === 0) return undefined;
  const slot = entry.blocks.findIndex(
    (block) => block.item.kind === "message" && block.item.index === index,
  );
  if (slot < 0) return undefined;
  const block = entry.blocks[slot]!;
  if (block.item.kind !== "message" || block.item.message.kind !== "assistant") return undefined;
  const hasMissingEarlierTranscript = entry.blocks.some(
    (candidate, candidateIndex) =>
      candidateIndex < slot &&
      candidate.item.kind === "message" &&
      candidate.item.index !== undefined &&
      candidate.item.index < index,
  );
  if (hasMissingEarlierTranscript) return undefined;
  // The frozen projection carries the leading gap row; count body rows only.
  const committedBody = Math.max(0, committedTexts.length - 1);
  if (committedBody === 0) return undefined;
  let thinkingCount = 0;
  for (const row of block.rows) {
    if (row.key.includes("-thinking") || row.key.includes("-think-")) thinkingCount += 1;
  }
  const bodyStart = 1 + thinkingCount; // rows[0] is the block's gap row
  const drop = Math.min(committedBody, Math.max(0, block.rows.length - bodyStart));
  if (drop === 0) return undefined;
  const rows = [...block.rows.slice(0, bodyStart), ...block.rows.slice(bodyStart + drop)];
  const blocks = [...entry.blocks];
  blocks[slot] = { ...block, height: rows.length, rows };
  const prefixHeights: number[] = [];
  let totalHeight = 0;
  for (const next of blocks) {
    totalHeight += next.height;
    prefixHeights.push(totalHeight);
  }
  return { blocks, prefixHeights, totalHeight };
}

function buildBlocks(options: {
  messages: ChatMessage[];
  streamingText: string;
  streamingReasoning: string;
  busy: boolean;
  thinkingMode: ThinkingDisplayMode;
  expandedThinking: number[];
  width: number;
  maxMessages: number;
  /** Focused transcript index for the dynamic frame (see TuiState.focusedMessageIndex). */
  focusedMessageIndex?: number;
  /** First transcript index owned by the dynamic frame; earlier rows are sealed. */
  historyStartIndex?: number;
  /** Document layout: live text renders the committed-prefix projection minus streamed rows. */
  documentMode?: boolean;
  /** Rows of the streaming assistant projection already appended to the stream. */
  committedStreamingRows?: number;
  /** Document layout: final assistant rows already frozen before an un-sealable entry. */
  sealedAssistantRows?: readonly PhysicalRow[];
  /** Row texts from the streaming projection already frozen into scrollback. */
  committedAssistantTexts?: readonly string[];
  /** Transcript index of the just-finalized streaming message whose frozen body rows must not re-render in the frame. */
  streamSealPendingIndex?: number;
  cache?: MessageHeightCache;
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  subagentRevision?: number;
  toolRevision?: number;
  subagentChange?: DynamicChange;
  toolChange?: DynamicChange;
}): { historyBlocks: HistoryBlock[]; prefixHeights: number[]; liveBlocks: HistoryBlock[]; totalHeight: number } {
  const entry = options.cache
    ? options.cache.getHistoryEntry(options.messages, {
      width: options.width,
      thinkingMode: options.thinkingMode,
      expandedThinking: options.expandedThinking,
      maxMessages: options.maxMessages,
      focusedMessageIndex: options.focusedMessageIndex,
      historyStartIndex: options.historyStartIndex,
      subagentById: options.subagentById,
      toolById: options.toolById,
      subagentRevision: options.subagentRevision,
      toolRevision: options.toolRevision,
      subagentChange: options.subagentChange,
      toolChange: options.toolChange,
    })
    : fallbackHistoryEntry(options);
  const buildLiveBlocks = (): HistoryBlock[] => {
    const live: HistoryBlock[] = [];
    const reasoningRows = options.streamingReasoning
      ? streamingPhysicalRows({
        streamingText: "",
        streamingReasoning: options.streamingReasoning,
        busy: options.busy,
        width: options.width,
        reasoningMode: options.thinkingMode,
      })
      : [];
    if (reasoningRows.length > 0) {
      // Live stack spacing convention: only the FIRST live row carries the
      // 1-row gap so the stack previews the next history assistant block.
      live.push({
        item: { kind: "streaming_reasoning" },
        height: 1 + reasoningRows.length,
        rows: [gapRow("live-gap"), ...reasoningRows],
      });
    }
    if (options.streamingText) {
      if (options.documentMode) {
        if (options.sealedAssistantRows && options.committedAssistantTexts) {
          const rows = assistantSealRemainingRows(options.sealedAssistantRows, options.committedAssistantTexts);
          if (rows.length > 0) {
            live.push({ item: { kind: "streaming_text" }, height: rows.length, rows });
          }
        } else {
          let rows: PhysicalRow[];
          const allRows = streamingAssistantRows(options.streamingText, {
            width: options.width,
            thinkingMode: options.thinkingMode,
            cache: options.cache,
          });
          const floor = Math.min(options.committedStreamingRows ?? 0, allRows.length);
          rows = allRows.slice(floor);
          live.push({ item: { kind: "streaming_text" }, height: Math.max(1, rows.length), rows });
        }
      } else {
        const textRows = streamingPhysicalRows({
          streamingText: options.streamingText,
          streamingReasoning: "",
          busy: options.busy,
          width: options.width,
          reasoningMode: options.thinkingMode,
        });
        const topMargin = options.streamingReasoning ? 0 : 1;
        const rows = [...(topMargin ? [gapRow("live-gap-text")] : []), ...textRows];
        live.push({ item: { kind: "streaming_text" }, height: Math.max(1, rows.length), rows });
      }
    }
    if (options.busy) {
      const topMargin = options.streamingReasoning || options.streamingText ? 0 : 1;
      const rows = [...(topMargin ? [gapRow("live-gap-busy")] : []), busyRow()];
      live.push({ item: { kind: "busy_status" }, height: rows.length, rows });
    }
    return live;
  };
  const liveBlocks = options.cache
    ? options.cache.getLiveBlocks({
      streamingText: options.streamingText,
      streamingReasoning: options.streamingReasoning,
      busy: options.busy,
      thinkingMode: options.thinkingMode,
      width: options.width,
      documentMode: options.documentMode ?? false,
      committedStreamingRows: options.committedStreamingRows ?? 0,
      sealedAssistantRows: options.sealedAssistantRows,
      committedAssistantTexts: options.committedAssistantTexts,
    }, buildLiveBlocks)
    : buildLiveBlocks();
  const liveTotalHeight = liveBlocks.reduce((sum, block) => sum + block.height, 0);
  // Document layout: drop the frozen body rows of the just-finalized message
  // from its frame copy (see applyStreamSealSlice).
  const sealSlice = options.documentMode ? applyStreamSealSlice(entry, options) : undefined;
  return {
    historyBlocks: sealSlice ? sealSlice.blocks : entry.blocks,
    prefixHeights: sealSlice ? sealSlice.prefixHeights : entry.prefixHeights,
    liveBlocks,
    totalHeight: (sealSlice ? sealSlice.totalHeight : entry.totalHeight) + liveTotalHeight,
  };
}

function gapRow(key: string): PhysicalRow {
  return { key, text: "", style: "assistant" };
}

function busyRow(): PhysicalRow {
  return { key: "busy-status", text: "", style: "muted" };
}

function fallbackHistoryEntry(options: Parameters<typeof buildBlocks>[0]): ArrayBlocksEntry {
  const blockStart = Math.max(0, options.messages.length - options.maxMessages, options.historyStartIndex ?? 0);
  const expanded = new Set(options.expandedThinking);
  const focusedMessageIndex = options.focusedMessageIndex ?? -1;
  const blocks: HistoryBlock[] = [];
  const prefixHeights: number[] = [];
  let totalHeight = 0;
  for (let index = blockStart; index < options.messages.length; index++) {
    const message = resolveTranscriptMessage(options.messages[index]!, options.subagentById ?? {}, options.toolById ?? {});
    const rows = messagePhysicalRows(message, index, {
      width: options.width,
      thinkingMode: options.thinkingMode,
      expanded: expanded.has(index),
      focused: index === focusedMessageIndex,
    });
    blocks.push({ item: { kind: "message", index, message }, height: rows.length, rows });
    totalHeight += rows.length;
    prefixHeights.push(totalHeight);
  }
  return {
    messages: options.messages,
    blockStart,
    width: options.width,
    thinkingMode: options.thinkingMode,
    expandedKey: options.expandedThinking.join(","),
    maxMessages: options.maxMessages,
    focusedMessageIndex,
    historyStartIndex: blockStart,
    subagentById: options.subagentById,
    toolById: options.toolById,
    subagentRevision: options.subagentRevision ?? 0,
    toolRevision: options.toolRevision ?? 0,
    blocks,
    prefixHeights,
    totalHeight,
  };
}

export function estimateViewportContentHeight(options: Omit<Parameters<typeof selectMessageViewport>[0], "scrollOffset" | "availableHeight"> & { cache?: MessageHeightCache }): number {
  return buildBlocks({ ...options, maxMessages: options.maxMessages ?? Number.MAX_SAFE_INTEGER }).totalHeight;
}

function upperBound(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle]! <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Build a bottom-anchored, row-addressable viewport over physical rows. */
export function selectMessageViewport(options: {
  messages: ChatMessage[];
  streamingText: string;
  streamingReasoning: string;
  busy: boolean;
  thinkingMode: ThinkingDisplayMode;
  expandedThinking: number[];
  scrollOffset: number;
  availableHeight: number;
  width: number;
  maxMessages?: number;
  /**
   * Focused transcript index, used by the Ink feed's reasoning focus
   * (Alt+Up/Down). Sealed rows are already written and never re-render, so
   * focus only applies inside the dynamic frame.
   */
  focusedMessageIndex?: number;
  /**
   * First transcript index owned by the dynamic frame. Sealed rows (already
   * emitted into the terminal's native scrollback via `<Static>`) are excluded
   * from scroll accounting, hints, and the rendered frame.
   */
  historyStartIndex?: number;
  /** Document layout: live text renders the committed-prefix projection minus streamed rows. */
  documentMode?: boolean;
  /** Rows of the streaming assistant projection already appended to the stream. */
  committedStreamingRows?: number;
  /** Document layout: final assistant rows already frozen before an un-sealable entry. */
  sealedAssistantRows?: readonly PhysicalRow[];
  /** Row texts from the streaming projection already frozen into scrollback. */
  committedAssistantTexts?: readonly string[];
  /** Transcript index of the just-finalized streaming message whose frozen body rows must not re-render in the frame. */
  streamSealPendingIndex?: number;
  /** Renderers may hide the hint row while retaining scroll accounting. */
  showHistoryHints?: boolean;
  /** Optional per-message height cache for completed history blocks. */
  cache?: MessageHeightCache;
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  subagentRevision?: number;
  toolRevision?: number;
  subagentChange?: DynamicChange;
  toolChange?: DynamicChange;
}): ViewportSelection {
  const heightBudget = Math.max(3, options.availableHeight);
  const showHistoryHints = options.showHistoryHints ?? true;
  const collection = buildBlocks({ ...options, maxMessages: options.maxMessages ?? Number.MAX_SAFE_INTEGER });
  const totalHeight = collection.totalHeight;
  const maxScrollOffset = Math.max(0, totalHeight - Math.max(1, heightBudget - 1));
  const scrollOffset = Math.max(0, Math.min(options.scrollOffset, maxScrollOffset));

  const { dataHeight, startRow, endRow } = resolveViewportWindow({
    heightBudget,
    totalHeight,
    scrollOffset,
    showHistoryHints,
  });

  const items: ViewportItem[] = [];
  if (showHistoryHints && startRow > 0) items.push({ kind: "history_hint", direction: "above", hiddenRows: startRow });

  const appendVisibleBlock = (block: HistoryBlock, blockStart: number): void => {
    const blockEnd = blockStart + block.height;
    const visibleStart = Math.max(blockStart, startRow);
    const visibleEnd = Math.min(blockEnd, endRow);
    if (visibleStart >= visibleEnd) return;
    const clipTop = visibleStart - blockStart;
    const rows = block.rows.slice(clipTop, clipTop + (visibleEnd - visibleStart));
    items.push({
      ...block.item,
      clipTop,
      visibleHeight: visibleEnd - visibleStart,
      rows,
    } as ViewportItem);
  };

  // History blocks are indexed by prefix sums. Locate the visible tail with
  // binary search, then visit only the blocks that can contribute rows.
  const historyPrefix = collection.prefixHeights;
  const firstHistory = upperBound(historyPrefix, startRow);
  const endHistory = endRow <= 0
    ? 0
    : Math.min(historyPrefix.length, upperBound(historyPrefix, endRow - 1) + 1);
  for (let index = firstHistory; index < endHistory; index++) {
    const blockStart = index === 0 ? 0 : historyPrefix[index - 1]!;
    appendVisibleBlock(collection.historyBlocks[index]!, blockStart);
  }

  let liveStart = historyPrefix.at(-1) ?? 0;
  for (const block of collection.liveBlocks) {
    appendVisibleBlock(block, liveStart);
    liveStart += block.height;
  }

  if (showHistoryHints && endRow < totalHeight) items.push({ kind: "history_hint", direction: "below", hiddenRows: totalHeight - endRow });
  return {
    items,
    hiddenAbove: startRow,
    hiddenBelow: totalHeight - endRow,
    pinnedToBottom: scrollOffset === 0,
    maxScrollOffset,
    totalHeight,
  };
}

export function clampScrollOffset(scrollOffset: number, maxScrollOffset: number): number {
  return Math.max(0, Math.min(scrollOffset, Math.max(0, maxScrollOffset)));
}

/**
 * Resolve the visible row window for a scroll offset.
 *
 * The history hints ("N lines above/below") consume rows from the same budget
 * as content, and whether each hint appears depends on the window the previous
 * pass produced — hence the fixed-point iteration. Callers that need to know
 * how many *content* rows fit (transcript search computing a jump) must use
 * this helper rather than assuming a constant hint count, or a mid-transcript
 * target lands a row off.
 */
export function resolveViewportWindow(options: {
  heightBudget: number;
  totalHeight: number;
  scrollOffset: number;
  showHistoryHints?: boolean;
}): { dataHeight: number; startRow: number; endRow: number } {
  const heightBudget = Math.max(3, options.heightBudget);
  const showHistoryHints = options.showHistoryHints ?? true;
  const totalHeight = options.totalHeight;
  // Match `selectMessageViewport`: the window is bottom-anchored, so the
  // largest usable offset keeps one content row on screen.
  const maxScrollOffset = Math.max(0, totalHeight - Math.max(1, heightBudget - 1));
  const scrollOffset = Math.max(0, Math.min(options.scrollOffset, maxScrollOffset));
  let dataHeight = heightBudget;
  let startRow = 0;
  let endRow = totalHeight;
  for (let pass = 0; pass < 3; pass++) {
    endRow = Math.max(0, totalHeight - scrollOffset);
    startRow = Math.max(0, endRow - dataHeight);
    const hints = showHistoryHints
      ? (startRow > 0 ? 1 : 0) + (endRow < totalHeight ? 1 : 0)
      : 0;
    dataHeight = Math.max(1, heightBudget - hints);
  }
  return { dataHeight, startRow, endRow };
}
