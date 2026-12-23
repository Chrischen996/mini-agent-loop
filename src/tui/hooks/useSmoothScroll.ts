// Smooth scrolling for the live transcript frame.
//
// Owns the `SmoothScrollController` (one per session), the reducer sync that
// keeps it aligned with `scrollOffset`/`maxScrollOffset`, and the one-shot
// hint printed the first time an upward page-up finds nothing left to scroll in
// the in-app window (deep history lives in the terminal's native scrollback).
//
// The controller is disposed on unmount so its animation timer cannot keep the
// event loop alive after the UI is gone.

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Dispatch } from "react";
import { SmoothScrollController } from "../smooth-scroll.ts";
import { useLazyRef } from "./useLazyRef.ts";
import type { TuiAction, TuiState } from "../state.ts";

export type UseSmoothScrollOptions = {
  state: TuiState;
  dispatch: Dispatch<TuiAction>;
  /** Inline/document layouts stream through the native scrollback channel. */
  usesStreamChannel: boolean;
};

export type UseSmoothScrollResult = {
  scrollBy: (delta: number) => void;
  jumpToBottom: () => void;
};

export function useSmoothScroll({ state, dispatch, usesStreamChannel }: UseSmoothScrollOptions): UseSmoothScrollResult {

  const stateRef = useRef(state);
  stateRef.current = state;
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;

  const smoothScrollRef = useLazyRef(() => new SmoothScrollController({
    getOffset: () => stateRef.current.scrollOffset,
    getMaxOffset: () => stateRef.current.maxScrollOffset,
    scrollTo: (offset) => dispatchRef.current({ type: "SCROLL_TO", offset }),
  }));
  const hintShownRef = useRef(false);

  const scrollBy = useCallback((delta: number) => {
    // Inline layout: deep history lives in the terminal's native scrollback,
    // not in the in-app window (which only covers the unsealed tail). Guide
    // the user once when an upward page-up finds nothing left to scroll.
    if (delta > 0 && usesStreamChannel && !hintShownRef.current) {
      const current = stateRef.current;
      const max = current.maxScrollOffset ?? 0;
      if (max <= 0 || current.scrollOffset >= max) {
        hintShownRef.current = true;
        dispatchRef.current({
          type: "ADD_NOTICE",
          title: "Scrolling history",
          text: "Earlier replies live in the terminal's native scrollback — use the mouse wheel, trackpad, or your terminal's scroll-back shortcut. PgUp/PgDn page the live view; Ctrl+G returns to the bottom; Ctrl+L clears the screen.",
        });
      }
    }
    smoothScrollRef.current.scrollBy(delta);
  }, [smoothScrollRef, usesStreamChannel]);

  const jumpToBottom = useCallback(() => {
    smoothScrollRef.current.jumpTo(0);
  }, [smoothScrollRef]);

  const previousMaxScrollOffsetRef = useRef(state.maxScrollOffset);
  useLayoutEffect(() => {
    const maxOffsetChanged = previousMaxScrollOffsetRef.current !== state.maxScrollOffset;
    previousMaxScrollOffsetRef.current = state.maxScrollOffset;
    smoothScrollRef.current.sync(state.scrollOffset, maxOffsetChanged);
  }, [smoothScrollRef, state.scrollOffset, state.maxScrollOffset]);

  useEffect(() => () => smoothScrollRef.current.dispose(), [smoothScrollRef]);

  return { scrollBy, jumpToBottom };
}
