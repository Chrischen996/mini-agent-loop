/**
 * In-app transcript search.
 *
 * The alternate screen has no terminal scrollback, so the terminal's own
 * search (`Cmd+F`, tmux copy-mode) cannot see the conversation. This module is
 * the in-app replacement: literal, case-insensitive matching over the messages
 * currently resident in `TuiState.messages`, plus the scroll offset needed to
 * bring a match into view.
 *
 * Scope note: search only covers the in-memory window. In the alternate layout
 * `pruneTranscriptAndDictionaries` may have moved older turns out of memory
 * (see `transcriptOffloadThreshold`); those turns are still in the persisted
 * session snapshot but are not searchable here.
 *
 * Everything here is pure: no React, no I/O, no global state.
 */

import type { ChatMessage, ThinkingDisplayMode, TuiState } from "./state.ts";
import { noticeMessage, pruneTranscriptAndDictionaries } from "./state.ts";
import { isAskUserToolName } from "../communication/ask-user.ts";
import {
  estimateViewportContentHeight,
  MessageHeightCache,
  resolveViewportWindow,
} from "./message-viewport.ts";

export type TranscriptSearchMatch = {
  /** Transcript index in `messages`. */
  index: number;
  message: ChatMessage;
  /** Short excerpt with the matched text wrapped in square brackets. */
  snippet: string;
  /**
   * Flow layouts: the match already sealed into the terminal's native
   * scrollback, so it is not inside the in-app dynamic frame.
   */
  inScrollback?: boolean;
};

/** Title of the notice that `/search` appends to the transcript. */
export const TRANSCRIPT_SEARCH_NOTICE_TITLE = "Transcript search";

const SNIPPET_RADIUS = 40;
const MAX_LISTED_MATCHES = 10;

/** Parse `/search <text>`; returns `undefined` for other commands or an empty query. */
export function parseTranscriptSearchCommand(
  input: string,
): { query: string } | undefined {
  const match = input.trim().match(/^\/search(?:\s+([\s\S]+))?$/i);
  if (!match) return undefined;
  const query = (match[1] ?? "").trim();
  return query ? { query } : undefined;
}

/** True for `/search` without a query, so the caller can print usage. */
export function isBareTranscriptSearchCommand(input: string): boolean {
  return /^\/search\s*$/i.test(input.trim());
}

/**
 * Text fields a message exposes to search, in display order.
 *
 * `tool_call` args are included because the rendered tool row shows them;
 * `result` covers the output. `subagent_call` exposes its task and result.
 */
function searchableFields(message: ChatMessage): string[] {
  switch (message.kind) {
    case "user":
      return [message.text];
    case "assistant":
      return [message.text, message.reasoning ?? ""];
    case "notice":
      return [message.title ?? "", message.text];
    case "error":
      return [message.text];
    case "tool_call":
      return isAskUserToolName(message.name) ? [] : [message.name, message.args, message.result ?? ""];
    case "subagent_call":
      return [message.taskName ?? message.agentPath ?? "", message.task, message.result ?? ""];
  }
}

/** Build an excerpt around the first literal match in `text`. */
function buildSnippet(text: string, query: string): string | undefined {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const at = haystack.indexOf(needle);
  if (at < 0) return undefined;
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(text.length, at + needle.length + SNIPPET_RADIUS);
  const before = start > 0 ? "…" : "";
  const after = end < text.length ? "…" : "";
  return `${before}${text.slice(start, at)}[${text.slice(at, at + needle.length)}]${text.slice(at + needle.length, end)}${after}`;
}

/**
 * Literal, case-insensitive substring search across the in-memory transcript.
 *
 * Regex metacharacters in `query` are treated as plain text. Each message
 * contributes at most one match (the first field that contains the query), so
 * the result list stays aligned with transcript positions.
 */
export function searchTranscript(
  messages: readonly ChatMessage[],
  query: string,
): TranscriptSearchMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const matches: TranscriptSearchMatch[] = [];
  messages.forEach((message, index) => {
    for (const field of searchableFields(message)) {
      const snippet = buildSnippet(field, needle);
      if (snippet) {
        matches.push({ index, message, snippet });
        return;
      }
    }
  });
  return matches;
}

/**
 * Translate a match's transcript index into `state.scrollOffset`.
 *
 * `scrollOffset` counts rows from the bottom: the viewport's visible window is
 * `[totalHeight - scrollOffset - dataHeight, totalHeight - scrollOffset)`.
 * Placing the match's first row at the top of that window gives
 * `scrollOffset = totalHeight - startRow - dataHeight`.
 *
 * Returns `undefined` when the geometry cannot be trusted (no width/height, the
 * message was trimmed out of the window, or the block index is missing); the
 * command layer then only reports the position instead of scrolling blindly.
 *
 * `historyStartIndex` is the first message still owned by the dynamic frame.
 * Flow layouts (document / inline) have already written everything before it
 * into the terminal's scrollback, so a match below that boundary cannot be
 * scrolled to inside the app — it is reported as `undefined` and the notice
 * points the user at the terminal instead.
 */
export function resolveSearchScrollTarget(options: {
  messages: ChatMessage[];
  matchIndex: number;
  width: number;
  availableHeight: number;
  thinkingMode: ThinkingDisplayMode;
  expandedThinking?: number[];
  streamingText?: string;
  streamingReasoning?: string;
  busy?: boolean;
  historyStartIndex?: number;
  maxMessages?: number;
  cache?: MessageHeightCache;
}): number | undefined {
  const {
    messages,
    matchIndex,
    width,
    availableHeight,
    thinkingMode,
    expandedThinking = [],
    streamingText = "",
    streamingReasoning = "",
    busy = false,
    historyStartIndex = 0,
    maxMessages = Number.MAX_SAFE_INTEGER,
    cache,
  } = options;
  if (!Number.isFinite(width) || width <= 0) return undefined;
  if (!Number.isFinite(availableHeight) || availableHeight <= 0) return undefined;
  // Sealed rows live in the terminal's scrollback. `getHistoryEntry` and the
  // height estimate below deliberately exclude them, so any offset derived for
  // such a match would describe rows the dynamic frame never paints.
  if (matchIndex < historyStartIndex) return undefined;

  const blockStart = Math.max(0, messages.length - maxMessages, historyStartIndex);
  const localIndex = matchIndex - blockStart;
  if (localIndex < 0 || localIndex >= messages.length - blockStart) return undefined;

  const heightCache = cache ?? new MessageHeightCache();
  const entry = heightCache.getHistoryEntry(messages, {
    width,
    thinkingMode,
    expandedThinking,
    maxMessages,
    historyStartIndex,
  });
  if (localIndex >= entry.prefixHeights.length) return undefined;
  const startRow = localIndex === 0 ? 0 : entry.prefixHeights[localIndex - 1]!;

  const totalHeight = estimateViewportContentHeight({
    messages,
    streamingText,
    streamingReasoning,
    busy,
    thinkingMode,
    expandedThinking,
    width,
    maxMessages,
    historyStartIndex,
    cache: heightCache,
  });
  if (totalHeight <= 0) return undefined;

  // A target placed at the top of the window shows both the "above" and
  // "below" hints, so the content rows available are fewer than
  // `availableHeight`. Reuse the viewport's own fixed-point resolver instead
  // of assuming a constant hint count, then solve for the offset that puts
  // `startRow` exactly at the top of the resulting content window.
  const maxOffset = Math.max(0, totalHeight - Math.max(1, Math.max(3, availableHeight) - 1));
  let offset = Math.max(0, Math.min(maxOffset, totalHeight - startRow - availableHeight));
  for (let pass = 0; pass < 3; pass++) {
    const window = resolveViewportWindow({
      heightBudget: availableHeight,
      totalHeight,
      scrollOffset: offset,
    });
    offset = Math.max(0, Math.min(maxOffset, totalHeight - startRow - window.dataHeight));
  }
  return offset;
}

/** Render the notice body for a search result set. */
export function formatTranscriptSearchNotice(
  matches: readonly TranscriptSearchMatch[],
  query: string,
): string {
  if (matches.length === 0) {
    return `No matches in the in-memory transcript for "${query}". The alternate screen only keeps a bounded history window.`;
  }
  const lines = [
    `${matches.length} match${matches.length === 1 ? "" : "es"} for "${query}":`,
    "",
  ];
  for (const match of matches.slice(0, MAX_LISTED_MATCHES)) {
    const suffix = match.inScrollback ? " (in terminal scrollback)" : "";
    lines.push(`#${match.index} [${match.message.kind}] ${match.snippet}${suffix}`);
  }
  const hidden = matches.length - MAX_LISTED_MATCHES;
  if (hidden > 0) lines.push(`… ${hidden} more match${hidden === 1 ? "" : "es"}`);
  if (matches.some((match) => match.inScrollback)) {
    lines.push(
      "",
      "Matches marked (in terminal scrollback) are no longer in the live frame. Use the terminal's own scrollback and search to reach them.",
    );
  }
  return lines.join("\n");
}

/**
 * Plan a `/search` result against the transcript the command is about to
 * publish.
 *
 * The notice is appended before the viewport is re-measured, and in the
 * alternate layout appending it can also trigger the one-time transcript
 * prune. Computing the scroll offset against the *current* messages is
 * therefore wrong twice over: the notice adds rows, and the prune can drop
 * older ones. Both change `totalHeight` and the retained window's start, so
 * the target's index and the row it sits on must be re-derived from the final
 * array.
 *
 * Pure: applies the same `pruneTranscriptAndDictionaries` the reducer will run,
 * so the planned notice text, target index, and offset all describe the state
 * the caller publishes next.
 */
export function planTranscriptSearch(options: {
  /** Live state; the planned notice is pruned exactly as the reducer will. */
  state: TuiState;
  query: string;
  width: number;
  availableHeight: number;
  thinkingMode: ThinkingDisplayMode;
  expandedThinking?: number[];
  streamingText?: string;
  streamingReasoning?: string;
  busy?: boolean;
  /** First message owned by the dynamic frame (flow layouts); 0 in alternate. */
  historyStartIndex?: number;
  maxMessages?: number;
  cache?: MessageHeightCache;
}): {
  matches: TranscriptSearchMatch[];
  noticeText: string;
  /** Index of the unique match in the post-notice transcript, if it survived. */
  targetIndex?: number;
  /** Scroll offset computed against the post-notice transcript. */
  offset?: number;
  /** Flow layouts: the unique match is only reachable in the terminal scrollback. */
  targetInScrollback?: boolean;
} {
  const historyStartIndex = Math.max(0, options.historyStartIndex ?? 0);
  const matches = searchTranscript(options.state.messages, options.query).map((match) => (
    match.index < historyStartIndex ? { ...match, inScrollback: true } : match
  ));
  const noticeText = formatTranscriptSearchNotice(matches, options.query);
  if (matches.length !== 1) return { matches, noticeText };

  const match = matches[0]!;
  const planned = pruneTranscriptAndDictionaries({
    ...options.state,
    messages: [...options.state.messages, noticeMessage(TRANSCRIPT_SEARCH_NOTICE_TITLE, noticeText)],
  });
  const targetIndex = planned.messages.findIndex((message) => message === match.message);
  if (targetIndex < 0) return { matches, noticeText };

  // The prune only drops entries from the head, so the sealed prefix keeps its
  // meaning: everything before `historyStartIndex` is still in scrollback.
  if (targetIndex < historyStartIndex) {
    return { matches, noticeText, targetIndex, targetInScrollback: true };
  }

  const offset = resolveSearchScrollTarget({
    messages: planned.messages,
    matchIndex: targetIndex,
    width: options.width,
    availableHeight: options.availableHeight,
    thinkingMode: options.thinkingMode,
    expandedThinking: options.expandedThinking ?? [],
    streamingText: options.streamingText ?? "",
    streamingReasoning: options.streamingReasoning ?? "",
    busy: options.busy ?? false,
    historyStartIndex,
    maxMessages: options.maxMessages ?? Number.MAX_SAFE_INTEGER,
    cache: options.cache,
  });
  return { matches, noticeText, targetIndex, ...(offset === undefined ? {} : { offset }) };
}
