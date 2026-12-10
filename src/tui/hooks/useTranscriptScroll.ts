// Scroll accounting for the live transcript frame.
//
// The dynamic frame renders only the unsealed tail (sealed rows already live in
// the terminal's native scrollback), so the scrollback math needs the height of
// exactly that tail. This hook measures it and keeps the reducer's max-offset
// in sync in two ordered layout effects:
//
//   1. publish the new max offset (with the one-shot `/search` intent), then
//   2. compensate for content growth so the rows under the user do not shift.
//
// The order matters: the compensation reads the range published by step 1, so
// it is never clamped against the previous (smaller) scrollback.

import { useLayoutEffect, useRef, type Dispatch } from "react";
import { estimateViewportContentHeight, type MessageHeightCache } from "../message-viewport.ts";
import type { PhysicalRow } from "../message-rows.ts";
import type { TuiAction, TuiState } from "../state.ts";

export type UseTranscriptScrollOptions = {
  state: TuiState;
  dispatch: Dispatch<TuiAction>;
  termWidth: number;
  /** Visible feed rows; the frame keeps at least three. */
  feedHeight: number;
  isDocumentLayout: boolean;
  /** First transcript index still owned by the dynamic frame. */
  historyStartIndex: number;
  documentMode: boolean;
  committedStreamingRows: number;
  sealedAssistantRows?: readonly PhysicalRow[];
  committedAssistantTexts?: readonly string[];
  streamSealPendingIndex: number | undefined;
  cache: MessageHeightCache;
};

export function useTranscriptScroll(options: UseTranscriptScrollOptions): number {
  const {
    state, dispatch, termWidth, feedHeight, isDocumentLayout, historyStartIndex,
    committedStreamingRows, sealedAssistantRows, committedAssistantTexts,
    streamSealPendingIndex, cache,
  } = options;

  const viewportContentHeight = estimateViewportContentHeight({
    messages: state.messages,
    streamingText: state.streamingText,
    streamingReasoning: state.streamingReasoning,
    busy: state.busy,
    thinkingMode: state.thinkingMode,
    expandedThinking: state.expandedThinking,
    width: termWidth,
    // Sealed rows live in the terminal's native scrollback (inline mode);
    // scroll accounting covers only the dynamic frame's transcript.
    historyStartIndex,
    documentMode: isDocumentLayout,
    committedStreamingRows,
    sealedAssistantRows,
    committedAssistantTexts,
    streamSealPendingIndex,
    // Estimate against the FULL canonical transcript (no 500 cap) so the scroll
    // offset/scrollback math covers the entire history the user can page back
    // through, matching Antigravity-style scrolling.
    maxMessages: Number.MAX_SAFE_INTEGER,
    // Must match the feed's focused index: the shared height cache keys on it,
    // so a mismatch would make estimate and render invalidate each other on
    // every focus change.
    focusedMessageIndex: state.focusedMessageIndex,
    cache,
  });

  useLayoutEffect(() => {
    dispatch({
      type: "SET_MAX_SCROLL_OFFSET",
      offset: Math.max(0, viewportContentHeight - Math.max(1, Math.max(3, feedHeight) - 1)),
      // A `/search` jump is already expressed in the post-update geometry:
      // carry the intent through this measurement so the growth compensation
      // below does not shift it a second time.
      ...(state.explicitScrollIntent ? { explicitIntent: true } : {}),
    });
  }, [dispatch, viewportContentHeight, feedHeight, state.explicitScrollIntent]);

  const previousViewportHeightRef = useRef(viewportContentHeight);
  useLayoutEffect(() => {
    const previous = previousViewportHeightRef.current;
    previousViewportHeightRef.current = viewportContentHeight;
    // The jump was planned against this height, so it is not "content grew
    // under the user" — compensating would push the target out of view. The
    // intent is one-shot: the next manual scroll clears it.
    if (state.explicitScrollIntent) {
      dispatch({ type: "CLEAR_EXPLICIT_SCROLL_INTENT" });
      return;
    }
    // The max-offset effect above runs first, so this compensation is not
    // clamped against the previous (smaller) scrollback range.
    if (state.scrollOffset > 0 && viewportContentHeight > previous) {
      dispatch({ type: "SCROLL_BY", delta: viewportContentHeight - previous });
    }
  }, [dispatch, viewportContentHeight, state.scrollOffset, state.explicitScrollIntent]);

  return viewportContentHeight;
}
