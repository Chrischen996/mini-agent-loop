// Inline/document layout stream emission for the Ink session view.
//
// Two channels feed the terminal:
//
// 1. The dynamic Ink frame (what React renders every tick), which only holds
//    the unsealed tail plus chrome.
// 2. The static-burst channel (`writeStaticBurst`), which writes finalized
//    transcript rows straight into the terminal's native scrollback.
//
// This hook owns the second channel: it decides what is sealed, tracks how much
// of it was already emitted per transcript generation, appends closed streaming
// paragraphs in document mode, and reprints the visible window on resize.
//
// Invariants (do not weaken):
// - without an emitter (tests render App directly, alternate layout) nothing is
//   sliced out of the frame, or sealed history would vanish from the screen;
// - rows are emitted at most once per transcript generation, and a swapped
//   transcript (reset / restore) re-emits from scratch;
// - a retried stream keeps its frozen prefix and only emits the remainder.

import { useLayoutEffect, useMemo, useRef } from "react";
import type { Dispatch, MutableRefObject } from "react";
import type { ChatMessage, TuiAction, TuiState } from "../state.ts";
import {
  buildSealedStaticItems,
  type MessageHeightCache,
  streamingAssistantRows,
  type SealedStaticItem,
} from "../message-viewport.ts";
import { messagePhysicalRows, type PhysicalRow } from "../message-rows.ts";
import {
  assistantSealRemainingRows,
  collectResizeRefreshRows,
  computeCommitBoundary,
  rowTexts,
} from "../stream-commit.ts";
import { formatSealedRowsText } from "../components/MessageFeed.tsx";
import { headerStaticText } from "../components/Header.tsx";

type StreamLedger = {
  offset: number;
  rowCount: number;
  width: number;
  lastText: string;
  texts: string[];
};

/**
 * Whether `next` continues `prev` as a reasoning-placeholder replacement
 * instead of swapping the transcript (reset / restore / rewind). The reducer
 * replaces a reasoning-only placeholder assistant (empty answer text, kept
 * for its thinking rows) with the final answer in one swap: one middle entry
 * drops, the answer appends, length unchanged. That swap keeps the emission
 * position — re-emitting the whole sealed prefix over the live conversation
 * is exactly the "extra layer above the user message" duplication.
 *
 * Returns the transcript index of the dropped placeholder, or -1 when the
 * arrays are not a placeholder replacement.
 */
function placeholderReplacementIndex(
  prev: readonly ChatMessage[],
  next: readonly ChatMessage[],
): number {
  if (prev.length < 2 || next.length !== prev.length || next[0] !== prev[0]) return -1;
  const appended = next[next.length - 1]!;
  if (appended.kind !== "assistant" || appended.text === "") return -1;
  for (let skip = 0; skip < prev.length; skip += 1) {
    const dropped = prev[skip]!;
    if (dropped.kind !== "assistant" || dropped.text !== "") continue;
    let matches = true;
    for (let prevCursor = 0; prevCursor < prev.length; prevCursor += 1) {
      if (prevCursor === skip) continue;
      const nextCursor = prevCursor < skip ? prevCursor : prevCursor - 1;
      if (next[nextCursor] !== prev[prevCursor]) { matches = false; break; }
    }
    if (matches) return skip;
  }
  return -1;
}

export type UseStreamBurstsOptions = {
  state: TuiState;
  dispatchRef: MutableRefObject<Dispatch<TuiAction>>;
  /** Inline or document layout: sealed rows go to the native scrollback. */
  usesStreamChannel: boolean;
  /** Document layout: the header and live paragraphs stream too. */
  isDocumentLayout: boolean;
  writeStaticBurst?: (text: string) => void;
  termWidth: number;
  termHeight: number;
  cwd: string;
  /** UI label for the active model (custom display name or provider/model). */
  modelLabel?: string;
  /** Inactive sessions must never print into the shared terminal. */
  active: boolean;
  /**
   * Bumped by the root container every time it clears the shared screen (the
   * dashboard window opening or closing, an agent switch). The active session
   * then reprints its OWN identity line and newest transcript window against
   * the cleared screen, so one session's rows can never be read as another's.
   */
  screenEpoch: number;
  /** Which session owns the rows currently on screen (e.g. "Agent 2"). */
  sessionLabel?: string;
  heightCache: MessageHeightCache;
  /** Bumped when the theme changes so the visible window is reprinted once. */
  resizeRefreshRef: MutableRefObject<number>;
};

export type StreamBursts = {
  /** Messages that reached their final form; the frame starts after them. */
  sealedStatic: { sealedCount: number; items: SealedStaticItem[] };
  /** Generation counter for the transcript array (see the hook body). */
  generation: number;
  /** Index of the assistant message waiting to be sealed, when known. */
  streamSealPendingIndex: number | undefined;
  /** Full physical rows of the pending assistant message. */
  sealedPendingAssistantRows: PhysicalRow[] | undefined;
  /** Row texts already frozen for the pending assistant message. */
  committedPendingAssistantTexts: string[] | undefined;
  /** Document mode: live rows already committed to the stream. */
  committedStreamingRows: number;
};

export function useStreamBursts(options: UseStreamBurstsOptions): StreamBursts {
  const {
    state,
    dispatchRef,
    usesStreamChannel,
    isDocumentLayout,
    writeStaticBurst,
    termWidth,
    termHeight,
    cwd,
    modelLabel,
    active,
    screenEpoch,
    sessionLabel,
    heightCache,
    resizeRefreshRef,
  } = options;

  // The emission position is tracked per transcript GENERATION: append-only
  // growth of `state.messages` keeps it, any other array swap (RESET, session
  // restore, rewind) resets it so the swapped transcript re-emits from
  // scratch while ordinary appends never re-emit sealed rows.
  const sealedGenerationRef = useRef({ array: state.messages, generation: 0 });
  if (sealedGenerationRef.current.array !== state.messages) {
    const previous: ChatMessage[] = sealedGenerationRef.current.array;
    const appendOnly = previous.length > 0 &&
      state.messages.length >= previous.length &&
      state.messages[0] === previous[0] &&
      state.messages[previous.length - 1] === previous[previous.length - 1];
    // The reducer replaces a reasoning-only placeholder (empty answer text)
    // with the final answer in one swap that drops the middle placeholder and
    // appends the answer. That is a CONTENT continuation of the same
    // transcript, not a swap: re-emitting the whole sealed prefix over the
    // live conversation is exactly the "extra layer above the user message"
    // duplicate.
    const placeholderReplaced = placeholderReplacementIndex(previous, state.messages) >= 0;
    sealedGenerationRef.current = {
      array: state.messages,
      generation: appendOnly || placeholderReplaced
        ? sealedGenerationRef.current.generation
        : sealedGenerationRef.current.generation + 1,
    };
  }

  const sealedStatic = useMemo(() => {
    // The sealed split requires the burst channel: without an emitter (tests
    // render App directly, alternate layout), every row must stay in the
    // dynamic frame or sealed history would vanish from the screen entirely.
    if (!usesStreamChannel || !writeStaticBurst) return { sealedCount: 0, items: [] };
    return buildSealedStaticItems({
      messages: state.messages,
      width: termWidth,
      thinkingMode: state.thinkingMode,
      expandedThinking: state.expandedThinking,
      subagentById: state.subagentById,
      toolById: state.toolById,
      subagentRevision: state.subagentRevision,
      toolRevision: state.toolRevision,
      sealedSubagentCards: true,
      cache: heightCache,
    });
  }, [
    usesStreamChannel,
    writeStaticBurst,
    state.messages,
    termWidth,
    state.thinkingMode,
    state.expandedThinking,
    state.subagentById,
    state.toolById,
    state.subagentRevision,
    state.toolRevision,
    heightCache,
  ]);

  // Document layout ledger: rows of the streaming assistant projection that
  // were already appended to the stream. Sealing the finalized message must
  // only emit the uncommitted remainder (longest-common-prefix dedup).
  const streamLedgerRef = useRef<StreamLedger>({ offset: 0, rowCount: 0, width: 0, lastText: "", texts: [] });
  /**
   * Screen epoch this session last printed rows for. The screen (re)print
   * effect at the bottom of the hook compares it with `screenEpoch` to know
   * whether the visible rows are already this session's own.
   */
  const screenPrintedRef = useRef(-1);
  /**
   * Set when a screen change needs a full reprint. The seal and streaming
   * effects then only advance their ledgers instead of emitting, so the
   * screen effect can print sealed history and the live prefix in the right
   * order — without it the live prefix would land above the sealed rows.
   */
  const rescreenPendingRef = useRef(false);

  // Render-side floor for the live text block: identical pure computation the
  // commit effect performs, so the frame tail and the stream never overlap.
  // Without the burst channel (tests render App directly) nothing may be
  // sliced out of the frame or the streamed rows would vanish.
  const streamRetryBaseline = state.streamRetryCommittedText;
  // The commit channel only appends streamed rows once every transcript entry
  // except the newest has sealed. A running subagent card or tool holds the
  // seal boundary; committing then would land the answer ahead of that card
  // in document order. The frame floor shares this predicate so held-back
  // rows stay visible in the frame instead of vanishing from both channels.
  const flowCommitActive = isDocumentLayout && writeStaticBurst !== undefined
    && sealedStatic.sealedCount >= state.messages.length - 1;
  const pendingAssistantIndex = state.streamSealPending
    ? state.messages.indexOf(state.streamSealPending.message)
    : -1;
  const streamSealPendingIndex = flowCommitActive && pendingAssistantIndex >= 0 ? pendingAssistantIndex : undefined;
  const sealedPendingAssistantRows = state.streamSealPending && pendingAssistantIndex >= 0 && flowCommitActive
    ? messagePhysicalRows(state.streamSealPending.message, pendingAssistantIndex, {
      width: termWidth,
      thinkingMode: state.thinkingMode,
      expanded: state.expandedThinking.includes(pendingAssistantIndex),
      focused: false,
    })
    : undefined;
  const committedPendingAssistantTexts = state.streamSealPending && flowCommitActive
    ? state.streamSealPending.committedText
      ? rowTexts(streamingAssistantRows(state.streamSealPending.committedText, {
        width: termWidth,
        thinkingMode: state.thinkingMode,
        cache: heightCache,
      }))
      : []
    : undefined;
  const committedStreamingRows = flowCommitActive && state.streamingText
    ? streamingAssistantRows(state.streamingText.slice(0, streamRetryBaseline ? 0 : computeCommitBoundary(state.streamingText)), {
      width: termWidth,
      thinkingMode: state.thinkingMode,
      cache: heightCache,
    }).length
    : 0;

  // Document layout: the identity header is part of the stream, not the
  // frame — printed once per transcript generation (and on model/cwd change)
  // above the first rows, then it scrolls away with the conversation.
  // It always names the owning session, so the rows on screen can never be
  // mistaken for another agent's transcript.
  const headerBurstRef = useRef({ generation: -1, signature: "", epoch: -1 });
  useLayoutEffect(() => {
    // Inactive sessions must never print into the shared terminal.
    if (!active || !isDocumentLayout || !writeStaticBurst) return;
    const generation = sealedGenerationRef.current.generation;
    const label = modelLabel ?? state.modelName;
    const signature = `${label}|${cwd}|${sessionLabel ?? ""}`;
    const current = headerBurstRef.current;
    if (current.generation === generation && current.signature === signature && current.epoch === screenEpoch) return;
    headerBurstRef.current = { generation, signature, epoch: screenEpoch };
    writeStaticBurst(`${headerStaticText({ width: termWidth, modelName: label, cwd, ...(sessionLabel ? { sessionLabel } : {}) })}\n`);
  }, [active, isDocumentLayout, writeStaticBurst, modelLabel, state.modelName, cwd, termWidth, state.messages, screenEpoch, sessionLabel]);

  // Emit newly sealed transcript rows into the native scrollback. Layout
  // effects run synchronously after the commit but before Ink's throttled
  // frame render, so the burst lands above the frame that follows it.
  //
  // Isolation: only the ACTIVE session may write. Background agents keep
  // running and sealing in their own state, but their rows belong to their own
  // screen — letting them through is what interleaves two conversations.
  const emittedStaticRef = useRef<{ epoch: number | undefined; generation: number; count: number }>({
    epoch: undefined,
    generation: -1,
    count: 0,
  });
  useLayoutEffect(() => {
    if (!active || !usesStreamChannel || !writeStaticBurst) return;
    const tracked = emittedStaticRef.current;
    const generation = sealedGenerationRef.current.generation;
    if (tracked.epoch === undefined) {
      // First screen for this session: print the whole sealed backlog once.
      tracked.epoch = screenEpoch;
      screenPrintedRef.current = screenEpoch;
    } else if (tracked.epoch !== screenEpoch) {
      // The screen this session last wrote to was cleared (dashboard window
      // opened/closed, another agent attached). Those rows are physically
      // gone; the whole backlog must not be dumped onto the new screen — the
      // screen effect prints the newest window instead.
      tracked.epoch = screenEpoch;
      tracked.generation = generation;
      tracked.count = sealedStatic.items.length;
      // The live ledger described rows on the cleared screen; drop it so the
      // screen effect owns what lands next.
      const ledger = streamLedgerRef.current;
      ledger.offset = 0;
      ledger.rowCount = 0;
      ledger.width = termWidth;
      ledger.lastText = "";
      ledger.texts = [];
      rescreenPendingRef.current = true;
      return;
    }
    if (tracked.generation !== generation) {
      tracked.generation = generation;
      tracked.count = 0;
    }
    if (sealedStatic.items.length <= tracked.count) return;
    const pending = sealedStatic.items.slice(tracked.count);
    tracked.count = sealedStatic.items.length;
    const ledger = streamLedgerRef.current;
    // Read the baseline straight from state: the reducer keeps it alive
    // through the assistant seal event (this effect is what clears it),
    // so a pure-text turn with no intermediate sealed items still dedupes
    // its retried stream against the frozen prefix. Only the FIRST sealed
    // assistant item of this batch may use it: later assistant messages
    // belong to fresh turns whose streams were not committed.
    let activeRetryBaseline = state.streamRetryCommittedText;
    const hadRetryBaseline = activeRetryBaseline !== undefined;
    for (const item of pending) {
      let rows = item.rows;
      if (isDocumentLayout && item.kind === "assistant") {
        // The streamed prefix is already frozen in the scrollback; skip it.
        const baselineRows = activeRetryBaseline
          ? streamingAssistantRows(activeRetryBaseline, {
            width: termWidth,
            thinkingMode: state.thinkingMode,
            cache: heightCache,
          })
          : [];
        const committedTexts: string[] = [...rowTexts(baselineRows), ...ledger.texts];
        // Each projection starts with the shared blank gap row; drop the seam
        // gap so the prefix match stays contiguous across a retry boundary.
        if (baselineRows.length > 0 && ledger.texts.length > 0 && committedTexts[baselineRows.length] === "") {
          committedTexts.splice(baselineRows.length, 1);
        }
        if (committedTexts.length > 0) {
          rows = assistantSealRemainingRows(rows, committedTexts);
        }
        ledger.offset = 0;
        ledger.rowCount = 0;
        ledger.texts = [];
        ledger.lastText = "";
        activeRetryBaseline = undefined;
      }
      if (rows.length > 0) writeStaticBurst(formatSealedRowsText(rows));
    }
    // Clear the state baseline whenever this batch observed one, even if the
    // assistant item consumed it: commit suppression must not outlive the
    // retried stream, or the next turn's streamed rows would be held back.
    if (isDocumentLayout && hadRetryBaseline) {
      dispatchRef.current({ type: "CLEAR_STREAM_RETRY_BASELINE" });
    }
  }, [active, usesStreamChannel, isDocumentLayout, writeStaticBurst, sealedStatic, termWidth, state.thinkingMode, state.streamRetryCommittedText, heightCache, dispatchRef]);

  // Document layout: append closed streaming paragraphs into the terminal
  // stream as they complete (fences/tables held back by computeCommitBoundary
  // until the block closes), so the whole conversation scrolls as one flow.
  // While a truncated stream is being retried the frozen prefix cannot be
  // retracted; one dim marker separates it from the regenerated answer so
  // the two copies read as "kept draft + regeneration" instead of a
  // duplicated reply.
  const retryNoteEmittedRef = useRef(false);
  useLayoutEffect(() => {
    if (!active || !isDocumentLayout || !writeStaticBurst) return;
    // A cleared screen is reprinted by the screen effect below, sealed rows
    // first; emitting the live prefix here would land it ABOVE them.
    if (rescreenPendingRef.current) return;
    const ledger = streamLedgerRef.current;
    if (state.streamRetryCommittedText) {
      if (!retryNoteEmittedRef.current) {
        retryNoteEmittedRef.current = true;
        writeStaticBurst(formatSealedRowsText([{
          key: "stream-retry-note",
          text: "· Connection lost — the partial answer above is kept while the request retries",
          style: "muted",
          dim: true,
        }]));
      }
      // The prefix before this retry is already frozen. Keep it for seal dedup,
      // but never append the regenerated stream until the turn is final.
      ledger.lastText = "";
      ledger.offset = 0;
      ledger.rowCount = 0;
      ledger.width = termWidth;
      return;
    }
    retryNoteEmittedRef.current = false;
    const text = state.streamingText;
    if (!text) return;
    if (!flowCommitActive) return;
    if (!text.startsWith(ledger.lastText)) {
      // Fresh stream generation (previous turn consumed or interrupted).
      ledger.offset = 0;
      ledger.rowCount = 0;
      ledger.texts = [];
      ledger.width = termWidth;
    }
    ledger.lastText = text;
    const project = (upto: number) =>
      streamingAssistantRows(text.slice(0, upto), { width: termWidth, thinkingMode: state.thinkingMode, cache: heightCache });
    if (ledger.width !== termWidth) {
      // Width flip mid-stream: rows already frozen keep their old wrap;
      // rebaseline the ledger so the live floor and dedup stay aligned.
      ledger.width = termWidth;
      const base = project(ledger.offset);
      ledger.rowCount = base.length;
      ledger.texts = rowTexts(base);
    }
    const boundary = computeCommitBoundary(text);
    if (boundary <= ledger.offset) return;
    const rows = project(boundary);
    const fresh = rows.slice(ledger.rowCount);
    ledger.offset = boundary;
    ledger.rowCount = rows.length;
    ledger.texts = rowTexts(rows);
    if (fresh.length > 0) writeStaticBurst(formatSealedRowsText(fresh));
  }, [active, isDocumentLayout, writeStaticBurst, state.streamingText, termWidth, state.thinkingMode, state.messages.length, sealedStatic.sealedCount, heightCache]);

  /**
   * Screen (re)print: owns both the width-change refresh and the screen-epoch
   * hand-off, because both want exactly the same thing — reprint this
   * session's newest rows onto the visible screen.
   *
   * Width change (gemini-cli style): rows already frozen into the scrollback
   * carry a stale wrap, so the newest window is re-printed at the new width;
   * older copies stay in the scrollback and the visible region is correct
   * again. Document mode also refreshes the committed streaming prefix.
   *
   * Screen epoch (dashboard window opened/closed, another agent attached):
   * the root cleared the shared screen, so rows belonging to the previous
   * session/screen are physically gone. Whichever session owns the new screen
   * must print ITS OWN rows — otherwise the conversation left on screen could
   * be read as the current agent's. `screenPrintedRef` is set by the header /
   * seal effects when they already wrote on this epoch, so a first mount or a
   * fresh activation never duplicates its own history.
   *
   * Inactive sessions never print: when one later activates with a stale
   * epoch or width, the refs intentionally stay behind and this effect fires.
   */
  useLayoutEffect(() => {
    if (!active || !usesStreamChannel || !writeStaticBurst) return;
    const screenChanged = screenPrintedRef.current !== screenEpoch;
    const widthChanged = resizeRefreshRef.current !== termWidth;
    if (!screenChanged && !widthChanged) return;
    screenPrintedRef.current = screenEpoch;
    resizeRefreshRef.current = termWidth;
    rescreenPendingRef.current = false;
    if (sealedStatic.items.length > 0) {
      const window = collectResizeRefreshRows(sealedStatic.items, { minRows: termHeight });
      if (window.length > 0) writeStaticBurst(formatSealedRowsText(window));
    }
    if (flowCommitActive && state.streamingText) {
      const boundary = computeCommitBoundary(state.streamingText);
      if (boundary > 0) {
        const rows = streamingAssistantRows(state.streamingText.slice(0, boundary), {
          width: termWidth,
          thinkingMode: state.thinkingMode,
          cache: heightCache,
        });
        const tail = rows.slice(Math.max(0, rows.length - termHeight));
        if (tail.length > 0) writeStaticBurst(formatSealedRowsText(tail));
        // The live ledger now mirrors what was just printed, so the streaming
        // effect continues from here instead of re-emitting the prefix.
        const ledger = streamLedgerRef.current;
        ledger.width = termWidth;
        ledger.lastText = state.streamingText;
        ledger.offset = boundary;
        ledger.rowCount = rows.length;
        ledger.texts = rowTexts(rows);
      }
    }
  }, [
    active,
    screenEpoch,
    usesStreamChannel,
    writeStaticBurst,
    termWidth,
    termHeight,
    sealedStatic,
    state.streamingText,
    state.thinkingMode,
    heightCache,
    resizeRefreshRef,
    flowCommitActive,
  ]);

  return {
    sealedStatic,
    generation: sealedGenerationRef.current.generation,
    streamSealPendingIndex,
    sealedPendingAssistantRows,
    committedPendingAssistantTexts,
    committedStreamingRows,
  };
}
