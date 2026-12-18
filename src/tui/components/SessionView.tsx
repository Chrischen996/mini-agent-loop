// The per-session frame: header, transcript feed, overlays, and the pinned
// bottom chrome.
//
// This is the whole render tree of one conversation. It is presentational —
// `AgentSessionApp` owns the reducer, effects, and every callback passed in
// here. The component exists so the session file stays about state ownership
// and effect wiring instead of accumulating JSX.
//
// Feed inputs are passed as scalars (sealed boundary, committed row counts)
// rather than as a pre-built `MessageFeed` element, so this file — not the
// parent — owns the 30-key feed prop list. Overlays and the footer keep their
// own grouped prop objects, which the parent assembles from live state.

import React from "react";
import { Box } from "ink";
import { Header } from "./Header.tsx";
import { MessageFeed } from "./MessageFeed.tsx";
import { Overlays } from "./Overlays.tsx";
import { ThemeDialog } from "./ThemeDialog.tsx";
import { SessionFooter } from "./SessionFooter.tsx";
import type { MessageHeightCache } from "../message-viewport.ts";
import type { PhysicalRow } from "../message-rows.ts";
import type { TuiState } from "../state.ts";

export type SessionViewProps = {
  state: TuiState;
  /** Friendly label for the active model; defaults to the canonical reference. */
  modelLabel?: string;
  termWidth: number;
  termHeight: number;
  isDocumentLayout: boolean;
  dashboardOpen: boolean;
  cwd: string;
  showWelcome: boolean;
  feed: {
    /** Sealed transcript rows already emitted into native scrollback. */
    sealedCount: number;
    committedStreamingRows: number;
    sealedAssistantRows?: readonly PhysicalRow[];
    committedAssistantTexts?: readonly string[];
    streamSealPendingIndex: number | undefined;
    feedHeight: number;
    /** Visible todo rows; the feed reserves a panel slot when > 0. */
    todoRows: number;
    heightCache: MessageHeightCache;
  };
  theme: {
    open: boolean;
    onSelect: (name: string) => void;
    onCancel: () => void;
  };
  overlays: React.ComponentProps<typeof Overlays>;
  footer: React.ComponentProps<typeof SessionFooter>;
};

export function SessionView({
  state,
  modelLabel = state.modelName,
  termWidth,
  termHeight,
  isDocumentLayout,
  dashboardOpen,
  cwd,
  showWelcome,
  feed,
  theme,
  overlays,
  footer,
}: SessionViewProps): React.ReactElement {
  return (
    <Box flexDirection="column" width={termWidth} height={isDocumentLayout ? undefined : termHeight} overflow="hidden">
      {/* Inline layout emits sealed transcript blocks directly through the
          renderer's static-burst channel (see writeStaticBurst); the dynamic
          frame never re-renders them. Document layout additionally streams
          the header once, so nothing above the tail is pinned. */}
      {isDocumentLayout ? null : (
        <Header modelName={modelLabel} cwd={cwd} showWelcome={showWelcome} dashboardOpen={dashboardOpen} />
      )}

      <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
        <MessageFeed
          messages={state.messages}
          streamingText={state.streamingText}
          streamingReasoning={state.streamingReasoning}
          thinkingMode={state.thinkingMode}
          expandedThinking={state.expandedThinking}
          focusedMessageIndex={state.focusedMessageIndex}
          busy={state.busy}
          status={state.status}
          pendingPermission={state.pendingPermission}
          turnStartedAt={state.turnStartedAt}
          lastStreamAt={state.lastStreamAt}
          spinnerMessage={state.spinnerMessage}
          todoPanelVisible={feed.todoRows > 0}
          subagentById={state.subagentById}
          subagentRevision={state.subagentRevision}
          subagentChange={state.subagentChange}
          toolById={state.toolById}
          toolRevision={state.toolRevision}
          toolChange={state.toolChange}
          activeToolId={state.activeToolId}
          availableHeight={feed.feedHeight}
          width={termWidth}
          scrollOffset={state.scrollOffset}
          historyStartIndex={feed.sealedCount}
          documentMode={isDocumentLayout}
          committedStreamingRows={feed.committedStreamingRows}
          sealedAssistantRows={feed.sealedAssistantRows}
          committedAssistantTexts={feed.committedAssistantTexts}
          streamSealPendingIndex={feed.streamSealPendingIndex}
          showHistoryHints={!isDocumentLayout}
          heightCache={feed.heightCache}
        />
        {theme.open ? <ThemeDialog onSelect={theme.onSelect} onCancel={theme.onCancel} /> : null}
        <Overlays {...overlays} />
      </Box>

      <SessionFooter {...footer} />
    </Box>
  );
}
