import { resolveTranscriptMessage, type ChatMessage, type ThinkingDisplayMode } from "./state.ts";
import { messagePhysicalRows, projectAssistantBodyRows, streamingGapRow, type PhysicalRow } from "./message-rows.ts";
import { computeCommitBoundary } from "./stream-commit.ts";

export type RawViewportItem =
  | { kind: "message"; index: number; message: ChatMessage }
  | { kind: "streaming_reasoning" }
  | { kind: "streaming_text" }
  | { kind: "busy_status" };

export type ViewportItem =
  | { kind: "history_hint"; direction: "above" | "below"; hiddenRows: number }
  | ({ kind: "message"; index: number; message: ChatMessage } & ViewportSliceInfo)
  | ({ kind: "streaming_reasoning" } & ViewportSliceInfo)
  | ({ kind: "streaming_text" } & ViewportSliceInfo)
  | ({ kind: "busy_status" } & ViewportSliceInfo);

export type ViewportSelection = {
  items: ViewportItem[];
  hiddenAbove: number;
  hiddenBelow: number;
  pinnedToBottom: boolean;
  maxScrollOffset: number;
  totalHeight: number;
};

/** Physical-row slice handed to the feed for one viewport block. */
export type ViewportSliceInfo = {
  clipTop: number;
  visibleHeight: number;
  rows: PhysicalRow[];
};

export type HistoryBlock = { item: RawViewportItem; height: number; rows: PhysicalRow[] };

type PerMessageEntry = { width: number; thinkingMode: ThinkingDisplayMode; expanded: boolean; focused: boolean; rows: PhysicalRow[] };

/**
 * Variants kept per message. Resize is debounced to the final width, and
 * thinking mode toggles between two modes; one slot threw the old projection
 * away and forced a full cold reflow on every A→B→A transition. Two slots
 * keep that common case warm without doubling memory further.
 */
const MESSAGE_VARIANT_CACHE_SIZE = 2;

/** One cached walk of a specific messages array — the "window" layer. */
export type DynamicChange = { id: string; index: number; revision: number; kind?: "subagent" | "tool" };

export type ArrayBlocksEntry = {
  messages: ChatMessage[];
  /** First transcript index represented by `blocks[0]`. */
  blockStart: number;
  width: number;
  thinkingMode: ThinkingDisplayMode;
  expandedKey: string;
  maxMessages: number;
  /** Focused transcript index (or -1); part of the block cache identity. */
  focusedMessageIndex: number;
  /** First transcript index owned by the dynamic frame (sealed prefix excluded). */
  historyStartIndex: number;
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  subagentRevision: number;
  toolRevision: number;
  blocks: HistoryBlock[];
  /** Prefix sums let the viewport locate the visible tail without walking N blocks. */
  prefixHeights: number[];
  totalHeight: number;
};

export type LiveBlocksKey = {
  streamingText: string;
  streamingReasoning: string;
  busy: boolean;
  thinkingMode: ThinkingDisplayMode;
  width: number;
  documentMode: boolean;
  committedStreamingRows: number;
  sealedAssistantRows?: readonly PhysicalRow[];
  committedAssistantTexts?: readonly string[];
};

type LiveBlocksEntry = {
  key: LiveBlocksKey;
  blocks: HistoryBlock[];
};

// Keep a handful of recent arrays so session restore / rewind (which swap in
// a brand-new messages array) does not thrash the cache, but do not retain
// arrays forever.
const ARRAY_ENTRIES_CAP = 8;

/**
 * Two-layer physical-row cache for completed history blocks.
 *
 * Layer 1 (per message, WeakMap): ordinary `ChatMessage` entries are
 * immutable once appended, so the object reference is a safe key. The cached
 * value is the projected `PhysicalRow[]` itself — scroll accounting and the
 * rendered frame consume the exact same rows, so estimates can no longer
 * drift from what the terminal shows (the root cause of clipped-row
 * misalignment for CJK/emoji/long markdown). `width` / `thinkingMode` /
 * `expanded` act as validity guards: a resize, mode switch, or expand toggle
 * recomputes exactly the affected entries. WeakMap keeps superseded message
 * objects from leaking as the session grows.
 *
 * Layer 2 (per messages array): the history walk and prefix sums are cached
 * for the specific array reference, with the same targeted single-block
 * repair for dynamic subagent/tool overlays as before. While streaming,
 * `state.messages` is unchanged, so the App estimates stay O(1).
 */
// Key prefix shared by every streaming projection: `messagePhysicalRows`
// for index -1 keys rows as `message--1-...`.
const STREAMING_KEY_PREFIX = "message--1";

/**
 * Incremental projection of streaming assistant text. The settled prefix
 * (per `computeCommitBoundary`) is projected once and cached; later calls
 * project only the newly settled lines plus the growing tail. The entry
 * is dropped when the text stops extending the cached prefix (new stream
 * generation or the bounded-preview reset), which costs one full
 * re-projection.
 */
type StreamingProjectionEntry = {
  width: number;
  thinkingMode: ThinkingDisplayMode;
  /** Settled prefix; always ends at a commit boundary (a line end). */
  text: string;
  /** Rows for the settled prefix, including the leading gap row. */
  rows: PhysicalRow[];
  fence: { open: boolean; lang: string };
  /** Source lines inside `text`; drives `lineIndexOffset` of the tail. */
  lineCount: number;
};

/** Source lines in a settled fragment (char scan — no string allocation). */
function countSettledLines(settled: string): number {
  if (!settled) return 0;
  let count = 0;
  for (let i = 0; i < settled.length; i += 1) if (settled.charCodeAt(i) === 10) count += 1;
  return count;
}

export class MessageHeightCache {
  private entries = new WeakMap<ChatMessage, PerMessageEntry[]>();
  private cacheHits = 0;
  private cacheMisses = 0;
  private arrayEntries: ArrayBlocksEntry[] = [];
  private liveEntry: LiveBlocksEntry | undefined;
  private sealedEntry:
    | {
      messages: ChatMessage[];
      width: number;
      thinkingMode: ThinkingDisplayMode;
      expandedKey: string;
      subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
      toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
      subagentRevision: number;
      toolRevision: number;
      sealedSubagentCards: boolean;
      sealedCount: number;
      items: SealedStaticItem[];
    }
    | undefined;
  private streamingEntry: StreamingProjectionEntry | undefined;

  get(
    message: ChatMessage,
    index: number,
    options: { width: number; thinkingMode: ThinkingDisplayMode; expanded: boolean; focused?: boolean },
  ): { height: number; rows: PhysicalRow[] } {
    const { width, thinkingMode, expanded } = options;
    const focused = options.focused === true;
    const variants = this.entries.get(message);
    if (variants) {
      for (const hit of variants) {
        if (
          hit.width === width &&
          hit.thinkingMode === thinkingMode &&
          hit.expanded === expanded &&
          hit.focused === focused
        ) {
          this.cacheHits += 1;
          return { height: hit.rows.length, rows: hit.rows };
        }
      }
    }
    this.cacheMisses += 1;
    const rows = messagePhysicalRows(message, index, { width, thinkingMode, expanded, focused });
    const next = variants ? [...variants, { width, thinkingMode, expanded, focused, rows }] : [
      { width, thinkingMode, expanded, focused, rows },
    ];
    if (next.length > MESSAGE_VARIANT_CACHE_SIZE) next.shift();
    this.entries.set(message, next);
    return { height: rows.length, rows };
  }

  /**
   * Find a cached entry whose blocks are a prefix of `messages`.
   *
   * The reducer appends by creating a new array with the same message object
   * references, so an append-only update can reuse every already-projected
   * block. Returns `undefined` when the array changed shape (rewind, offload,
   * resume) and a full projection is required.
   */
  private findAppendPrefix(
    messages: ChatMessage[],
    blockStart: number,
    options: {
      width: number;
      thinkingMode: ThinkingDisplayMode;
      expandedKey: string;
      maxMessages: number;
      focusedMessageIndex: number;
      historyStartIndex: number;
      subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
      toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
      subagentRevision: number;
      toolRevision: number;
    },
  ): { entry: ArrayBlocksEntry; reuseFrom: number; projectFrom: number } | undefined {
    for (let candidate = this.arrayEntries.length - 1; candidate >= 0; candidate--) {
      const entry = this.arrayEntries[candidate]!;
      if (
        entry.width !== options.width ||
        entry.thinkingMode !== options.thinkingMode ||
        entry.expandedKey !== options.expandedKey ||
        entry.maxMessages !== options.maxMessages ||
        entry.focusedMessageIndex !== options.focusedMessageIndex ||
        entry.historyStartIndex !== options.historyStartIndex ||
        entry.messages === messages ||
        messages.length < entry.messages.length ||
        // The new window may start later (sealing / maxMessages) but never
        // earlier: earlier entries would have to be projected from scratch.
        blockStart < entry.blockStart
      ) continue;
      const source = entry.messages;
      // Pointer comparisons only: an append shares every message object with
      // the cached array, and 2k of these cost microseconds. The expensive
      // part this avoids is re-projecting physical rows, not the scan.
      let shared = true;
      for (let index = 0; index < source.length; index++) {
        if (source[index] !== messages[index]) {
          shared = false;
          break;
        }
      }
      if (!shared) continue;
      return {
        entry,
        reuseFrom: Math.max(blockStart, entry.blockStart) - entry.blockStart,
        projectFrom: Math.max(entry.messages.length, blockStart),
      };
    }
    return undefined;
  }

  /**
   * Cached history blocks and aggregate rows for one messages array. O(1) when
   * the same array reference is passed again with the same params (the
   * streaming-flush hot path); a single layer-1 walk otherwise.
   */
  getHistoryEntry(
    messages: ChatMessage[],
    options: { width: number; thinkingMode: ThinkingDisplayMode; expandedThinking: number[]; maxMessages: number; focusedMessageIndex?: number; historyStartIndex?: number; subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>; toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>; subagentRevision?: number; toolRevision?: number; subagentChange?: DynamicChange; toolChange?: DynamicChange },
  ): ArrayBlocksEntry {
    const expandedKey = options.expandedThinking.join(",");
    const focusedMessageIndex = options.focusedMessageIndex ?? -1;
    const historyStartIndex = Math.max(0, options.historyStartIndex ?? 0);
    const currentSubagentRevision = options.subagentRevision ?? options.subagentChange?.revision ?? 0;
    const currentToolRevision = options.toolRevision ?? options.toolChange?.revision ?? 0;
    for (const entry of this.arrayEntries) {
      if (
        entry.messages !== messages ||
        entry.width !== options.width ||
        entry.thinkingMode !== options.thinkingMode ||
        entry.expandedKey !== expandedKey ||
        entry.maxMessages !== options.maxMessages ||
        entry.focusedMessageIndex !== focusedMessageIndex ||
        entry.historyStartIndex !== historyStartIndex
      ) continue;
      if (
        entry.subagentById === options.subagentById &&
        entry.toolById === options.toolById &&
        entry.subagentRevision === currentSubagentRevision &&
        entry.toolRevision === currentToolRevision
      ) return entry;
      const change = entry.subagentRevision + 1 === currentSubagentRevision
        ? options.subagentChange
        : entry.toolRevision + 1 === currentToolRevision
          ? options.toolChange
          : undefined;
      const changeKind = change === options.toolChange ? "tool" : "subagent";
      const expectedRevision = changeKind === "tool" ? currentToolRevision : currentSubagentRevision;
      const blockStart = Math.max(0, messages.length - options.maxMessages, historyStartIndex);
      if (
        change &&
        change.revision === expectedRevision &&
        ((changeKind === "subagent" && entry.subagentRevision + 1 === change.revision && entry.toolRevision === currentToolRevision) ||
          (changeKind === "tool" && entry.toolRevision + 1 === change.revision && entry.subagentRevision === currentSubagentRevision)) &&
        change.index >= blockStart &&
        change.index < messages.length
      ) {
        const localIndex = change.index - blockStart;
        const previous = entry.blocks[localIndex];
        const message = resolveTranscriptMessage(messages[change.index]!, options.subagentById ?? {}, options.toolById ?? {});
        const block = this.get(message, change.index, {
          width: options.width,
          thinkingMode: options.thinkingMode,
          expanded: options.expandedThinking.includes(change.index),
          focused: change.index === focusedMessageIndex,
        });
        const next: HistoryBlock = { item: { kind: "message", index: change.index, message }, height: block.height, rows: block.rows };
        if (previous) {
          entry.blocks[localIndex] = next;
          const heightDelta = next.height - previous.height;
          entry.totalHeight += heightDelta;
          for (let index = localIndex; index < entry.prefixHeights.length; index++) {
            entry.prefixHeights[index] = (entry.prefixHeights[index] ?? 0) + heightDelta;
          }
        }
        entry.subagentById = options.subagentById;
        entry.toolById = options.toolById;
        entry.subagentRevision = currentSubagentRevision;
        entry.toolRevision = currentToolRevision;
        return entry;
      }
      break;
    }
    const blockStart = Math.max(0, messages.length - options.maxMessages, historyStartIndex);
    const expanded = new Set(options.expandedThinking);
    // Append-only growth is the hot path (every tool result / assistant
    // message replaces the array). Reuse the longest cached prefix and
    // project only the tail instead of walking the whole transcript again.
    const reusable = this.findAppendPrefix(messages, blockStart, {
      width: options.width,
      thinkingMode: options.thinkingMode,
      expandedKey,
      maxMessages: options.maxMessages,
      focusedMessageIndex,
      historyStartIndex,
      subagentById: options.subagentById,
      toolById: options.toolById,
      subagentRevision: currentSubagentRevision,
      toolRevision: currentToolRevision,
    });
    const blocks: HistoryBlock[] = reusable
      ? reusable.entry.blocks.slice(reusable.reuseFrom)
      : [];
    if (reusable) {
      // Reuse the projected rows, but re-resolve cards whose overlay changed.
      // `MessageHeightCache.get` is a WeakMap hit for unchanged messages, so
      // this stays cheap while keeping a running subagent card current.
      for (let offset = 0; offset < blocks.length; offset++) {
        const index = reusable.entry.blockStart + reusable.reuseFrom + offset;
        const raw = messages[index];
        if (!raw) continue;
        const message = resolveTranscriptMessage(raw, options.subagentById ?? {}, options.toolById ?? {});
        const block = blocks[offset]!;
        if (block.item.kind === "message" && block.item.message === message) continue;
        const projected = this.get(message, index, {
          width: options.width,
          thinkingMode: options.thinkingMode,
          expanded: expanded.has(index),
          focused: index === focusedMessageIndex,
        });
        blocks[offset] = {
          item: { kind: "message", index, message },
          height: projected.height,
          rows: projected.rows,
        };
      }
    }
    const projectFrom = reusable ? reusable.projectFrom : blockStart;
    for (let index = projectFrom; index < messages.length; index++) {
      const message = resolveTranscriptMessage(messages[index]!, options.subagentById ?? {}, options.toolById ?? {});
      const block = this.get(message, index, {
        width: options.width,
        thinkingMode: options.thinkingMode,
        expanded: expanded.has(index),
        focused: index === focusedMessageIndex,
      });
      blocks.push({ item: { kind: "message", index, message }, height: block.height, rows: block.rows });
    }
    const prefixHeights: number[] = [];
    let totalHeight = 0;
    for (const block of blocks) {
      totalHeight += block.height;
      prefixHeights.push(totalHeight);
    }
    this.arrayEntries.push({
      messages,
      blockStart,
      width: options.width,
      thinkingMode: options.thinkingMode,
      expandedKey,
      maxMessages: options.maxMessages,
      focusedMessageIndex,
      historyStartIndex,
      subagentById: options.subagentById,
      toolById: options.toolById,
      subagentRevision: currentSubagentRevision,
      toolRevision: currentToolRevision,
      blocks,
      prefixHeights,
      totalHeight,
    });
    if (this.arrayEntries.length > ARRAY_ENTRIES_CAP) this.arrayEntries.shift();
    return this.arrayEntries.at(-1)!;
  }

  getLiveBlocks(key: LiveBlocksKey, build: () => HistoryBlock[]): HistoryBlock[] {
    const previous = this.liveEntry?.key;
    if (
      previous &&
      previous.streamingText === key.streamingText &&
      previous.streamingReasoning === key.streamingReasoning &&
      previous.busy === key.busy &&
      previous.thinkingMode === key.thinkingMode &&
      previous.width === key.width &&
      previous.documentMode === key.documentMode &&
      previous.committedStreamingRows === key.committedStreamingRows &&
      previous.sealedAssistantRows === key.sealedAssistantRows &&
      previous.committedAssistantTexts === key.committedAssistantTexts
    ) return this.liveEntry!.blocks;
    const blocks = build();
    this.liveEntry = { key, blocks };
    return blocks;
  }

  /**
   * Cached `<Static>` payload for the sealed transcript prefix. The `items`
   * array identity is stable until the seal boundary, width, thinking mode,
   * thinking expansion, or overlay state changes, so re-renders never re-emit
   * already-scrolled static output; growth emits exactly the newly sealed tail.
   */
  getSealedStaticEntry(
    messages: ChatMessage[],
    options: {
      width: number;
      thinkingMode: ThinkingDisplayMode;
      expandedThinking: number[];
      subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
      toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
      subagentRevision?: number;
      toolRevision?: number;
      sealedSubagentCards?: boolean;
    },
  ): { sealedCount: number; items: SealedStaticItem[] } {
    const expandedKey = options.expandedThinking.join(",");
    const subagentRevision = options.subagentRevision ?? 0;
    const toolRevision = options.toolRevision ?? 0;
    const sealedSubagentCards = options.sealedSubagentCards === true;
    const entry = this.sealedEntry;
    if (
      entry &&
      entry.messages === messages &&
      entry.width === options.width &&
      entry.thinkingMode === options.thinkingMode &&
      entry.expandedKey === expandedKey &&
      entry.subagentById === options.subagentById &&
      entry.toolById === options.toolById &&
      entry.subagentRevision === subagentRevision &&
      entry.toolRevision === toolRevision &&
      entry.sealedSubagentCards === sealedSubagentCards
    ) {
      return { sealedCount: entry.sealedCount, items: entry.items };
    }
    const result = computeSealedStaticItems(messages, options, this);
    this.sealedEntry = {
      messages,
      width: options.width,
      thinkingMode: options.thinkingMode,
      expandedKey,
      subagentById: options.subagentById,
      toolById: options.toolById,
      subagentRevision,
      toolRevision,
      sealedSubagentCards,
      sealedCount: result.sealedCount,
      items: result.items,
    };
    return result;
  }

  /**
   * Incremental streaming projection (document layout hot path).
   *
   * Re-projects only the lines that settled since the last call plus the
   * growing tail; the settled prefix rows are cached. Cold start, width /
   * thinking-mode changes, and new stream generations (text no longer
   * extends the cached prefix) fall back to one full projection.
   */
  getStreamingAssistantRows(text: string, options: { width: number; thinkingMode: ThinkingDisplayMode }): PhysicalRow[] {
    if (!text) return [];
    const { width, thinkingMode } = options;
    const entry = this.streamingEntry;
    if (entry && entry.width === width && entry.thinkingMode === thinkingMode && text.startsWith(entry.text)) {
      const settledEnd = computeCommitBoundary(text);
      if (settledEnd >= entry.text.length) {
        let settledRows = entry.rows;
        let fence = entry.fence;
        let settledText = entry.text;
        let lineCount = entry.lineCount;
        if (settledEnd > settledText.length) {
          const newlySettled = text.slice(settledText.length, settledEnd);
          const projected = projectAssistantBodyRows(newlySettled, {
            keyPrefix: STREAMING_KEY_PREFIX,
            width,
            initialFence: fence,
            lineIndexOffset: lineCount,
          });
          settledRows = [...settledRows, ...projected.rows];
          fence = projected.fence;
          settledText = text.slice(0, settledEnd);
          lineCount += countSettledLines(newlySettled);
        }
        this.streamingEntry = { width, thinkingMode, text: settledText, rows: settledRows, fence, lineCount };
        const tail = text.slice(settledEnd);
        if (!tail) return settledRows;
        const tailRows = projectAssistantBodyRows(tail, {
          keyPrefix: STREAMING_KEY_PREFIX,
          width,
          initialFence: fence,
          lineIndexOffset: lineCount,
        }).rows;
        return [...settledRows, ...tailRows];
      }
    }
    // Cold start or invalidated prefix: one full projection, cache the settled part.
    const boundary = computeCommitBoundary(text);
    const prefixText = text.slice(0, boundary);
    const projected = projectAssistantBodyRows(prefixText, { keyPrefix: STREAMING_KEY_PREFIX, width });
    const prefixRows = [streamingGapRow(), ...projected.rows];
    const prefixLineCount = countSettledLines(prefixText);
    this.streamingEntry = {
      width,
      thinkingMode,
      text: prefixText,
      rows: prefixRows,
      fence: projected.fence,
      lineCount: prefixLineCount,
    };
    const tailText = text.slice(boundary);
    if (!tailText) return prefixRows;
    const tailRows = projectAssistantBodyRows(tailText, {
      keyPrefix: STREAMING_KEY_PREFIX,
      width,
      initialFence: projected.fence,
      lineIndexOffset: prefixLineCount,
    }).rows;
    return [...prefixRows, ...tailRows];
  }

  clear(): void {
    this.entries = new WeakMap();
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.arrayEntries = [];
    this.liveEntry = undefined;
    this.sealedEntry = undefined;
    this.streamingEntry = undefined;
  }

  /** Test/benchmark counters: a long-session append should almost all hit. */
  getCacheStats(): { hits: number; misses: number } {
    return { hits: this.cacheHits, misses: this.cacheMisses };
  }
}

// ─── sealed transcript prefix (native-scrollback layouts) ───────────────────

export type SealedStaticItem = { index: number; kind: ChatMessage["kind"]; rows: PhysicalRow[] };

export type SealOverlays = {
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
};

/**
 * Whether a transcript message has reached its final rendered form.
 *
 * Sealed messages are emitted once through Ink's `<Static>` into the
 * terminal's native scrollback (inline layout mode) and are never re-rendered
 * by the dynamic frame afterwards.
 *
 * - user / assistant / notice / error entries are immutable once appended.
 * - tool cards seal once their lifecycle leaves "running": the result, status
 *   icon and duration are final.
 * - subagent cards stay interactive in pinned frames (expand/collapse and
 *   inner-event updates keep them in the dynamic region — mirroring Gemini
 *   CLI's "tool_group is never static" rule). In burst-channel layouts
 *   (inline/document, `sealedSubagentCards`), FINISHED cards seal into the
 *   native scrollback like any other block: without that, one card pins the
 *   sealed prefix forever and every later streamed answer is re-rendered by
 *   the frame on top of the rows the commit channel already froze.
 *
 * Note: a sealed block's rows are a frozen snapshot. Thinking-mode switches
 * and thinking-expansion toggles only affect the unsealed tail afterwards.
 */
export type SealOptions = {
  /** Burst-channel layouts (inline/document) seal finished subagent cards. */
  sealedSubagentCards?: boolean;
};

export function isSealableTranscriptMessage(
  message: ChatMessage,
  overlays: SealOverlays = {},
  options: SealOptions = {},
): boolean {
  const resolved = resolveTranscriptMessage(message, overlays.subagentById ?? {}, overlays.toolById ?? {});
  if (resolved.kind === "tool_call") return resolved.status !== "running";
  if (resolved.kind === "subagent_call") {
    return options.sealedSubagentCards === true && resolved.status !== "running";
  }
  return true;
}

/** Longest transcript prefix that has reached its final rendered form. */
export function sealedTranscriptCount(
  messages: readonly ChatMessage[],
  overlays: SealOverlays = {},
  options: SealOptions = {},
): number {
  let count = 0;
  while (count < messages.length && isSealableTranscriptMessage(messages[count]!, overlays, options)) count += 1;
  return count;
}



function computeSealedStaticItems(
  messages: ChatMessage[],
  options: {
    width: number;
    thinkingMode: ThinkingDisplayMode;
    expandedThinking: number[];
    subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
    toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
    /** Burst-channel layouts seal finished subagent cards (see SealOptions). */
    sealedSubagentCards?: boolean;
  },
  cache?: MessageHeightCache,
): { sealedCount: number; items: SealedStaticItem[] } {
  const expanded = new Set(options.expandedThinking);
  const items: SealedStaticItem[] = [];
  let sealedCount = 0;
  while (sealedCount < messages.length && isSealableTranscriptMessage(messages[sealedCount]!, options, { sealedSubagentCards: options.sealedSubagentCards })) {
    const index = sealedCount;
    const resolved = resolveTranscriptMessage(messages[index]!, options.subagentById ?? {}, options.toolById ?? {});
    // Same projection + cache the dynamic viewport uses, so the static copy is
    // pixel-identical to what the frame showed before the block sealed.
    const rows = cache
      ? cache.get(resolved, index, { width: options.width, thinkingMode: options.thinkingMode, expanded: expanded.has(index) }).rows
      : messagePhysicalRows(resolved, index, {
        width: options.width,
        thinkingMode: options.thinkingMode,
        expanded: expanded.has(index),
        focused: false,
      });
    items.push({ index, kind: resolved.kind, rows });
    sealedCount += 1;
  }
  return { sealedCount, items };
}

/**
 * Build the `<Static>` payload for the sealed transcript prefix. Row arrays are
 * snapshots from the shared height cache; the returned `items` array identity
 * is stable across calls with unchanged inputs (via the cache), so Ink only
 * emits newly sealed items.
 */
export function buildSealedStaticItems(options: {
  messages: ChatMessage[];
  width: number;
  thinkingMode: ThinkingDisplayMode;
  expandedThinking: number[];
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  subagentRevision?: number;
  toolRevision?: number;
  /** Burst-channel layouts seal finished subagent cards (see SealOptions). */
  sealedSubagentCards?: boolean;
  cache?: MessageHeightCache;
}): { sealedCount: number; items: SealedStaticItem[] } {
  if (!options.cache) return computeSealedStaticItems(options.messages, options);
  return options.cache.getSealedStaticEntry(options.messages, options);
}

export function estimateMessageHeight(
  message: ChatMessage,
  options: {
    width: number;
    thinkingMode: ThinkingDisplayMode;
    expandedThinking: ReadonlySet<number>;
    index: number;
    /** Must match the render path: focus can change wrapped row counts. */
    focused?: boolean;
  },
): number {
  // The projection is the single source of truth; reuse it so estimates and
  // rendered rows can never disagree.
  const { width, thinkingMode, expandedThinking, index } = options;
  return messagePhysicalRows(message, index, {
    width,
    thinkingMode,
    expanded: expandedThinking.has(index),
    focused: options.focused ?? false,
  }).length;
}


export {
  streamingAssistantRows,
  estimateViewportContentHeight,
  selectMessageViewport,
  clampScrollOffset,
  resolveViewportWindow,
} from "./message-viewport-selection.ts";
