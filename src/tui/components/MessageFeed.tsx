import React from "react";
import { Box, Text } from "ink";
import { resolveSubagentMessage, type ChatMessage, type PendingPermissionState, type ThinkingDisplayMode } from "../state.ts";
import { TUI_COLORS as C } from "../theme.ts";
import { selectMessageViewport, type MessageHeightCache } from "../message-viewport.ts";
import type { PhysicalRow } from "../message-rows.ts";
import { activityPresentation, activityRowColor, formatActivity, loadingGlyph, LOADING_FRAME_MS } from "../activity.ts";
import { statusLabel } from "../claude-style.ts";
import { bootProbe } from "../boot-trace.ts";
import { hexToAnsi, backgroundSlotColor, backgroundCodes } from "../render-line-format.ts";
import { terminalStringWidth } from "../terminal-width.ts";
import { codeTokenAttrs, codeTokenColor, type CodeSpan } from "../code-highlight.ts";

/** Compose one SGR sequence for a highlighted token run. */
function spanCodes(span: CodeSpan): string {
  const attrs = codeTokenAttrs(span.kind);
  const codes: string[] = [];
  if (attrs.dim) codes.push("2");
  if (attrs.italic) codes.push("3");
  codes.push(hexToAnsi(codeTokenColor(span.kind)));
  return `\x1b[${codes.join(";")}m`;
}

// ─── physical rows ───────────────────────────────────────────────────────────

function rowColor(row: PhysicalRow): string | undefined {
  if (row.tone === "success") return C.success;
  if (row.tone === "running") return C.running;
  if (row.tone === "error" || row.style === "error") return C.error;
  if (row.style === "thinking") return C.thinking;
  if (row.style === "tool" || row.style === "todo") return C.info;
  // The prompt body reads in the theme's foreground color, not the accent:
  // the accent is reserved for the `❯` marker (Claude Code keeps the typed
  // prompt white on its gray row). The marker is painted separately below.
  if (row.style === "user") return C.assistant;
  if (row.style === "border" || row.style === "muted") return C.muted;
  return undefined;
}

/**
 * Pad a row to its background-bar width in display cells.
 *
 * `String.length` is wrong here: a CJK prompt spends two cells per character
 * and a wide emoji spends two per cluster, so counting code units would leave
 * a ragged tinted edge. Rows already wider than the budget are returned
 * untouched — the projection wrapped them, so this is a defensive bound.
 */
function padToBar(text: string, fillWidth: number | undefined): string {
  if (fillWidth === undefined) return text;
  const missing = fillWidth - terminalStringWidth(text);
  return missing > 0 ? `${text}${" ".repeat(missing)}` : text;
}

/**
 * One terminal row, pre-wrapped by the shared projection.
 *
 * `wrap="truncate-end"` is a defensive bound only: rows arrive already
 * wrapped at the feed width, so nothing should ever exceed the column budget.
 * The old layout let whole markdown trees overflow `hidden` boxes under
 * negative top margins; Ink applies only the innermost clip, which is how
 * scrolled history escaped its slice and overwrote other frame rows.
 */
const PhysicalRowText = React.memo(function PhysicalRowText({ row, marker }: { row: PhysicalRow; marker: string }): React.ReactElement {
  // A row-level background slot becomes one continuous bar: marker, body and
  // padding all carry it, so the tint spans the feed's content width instead
  // of stopping at the last glyph.
  const background = row.background ? backgroundSlotColor(row.background) || undefined : undefined;
  const rowMarker = `${marker}${row.marker ?? ""}`;
  if (row.spans?.length) {
    return (
      <Text wrap="truncate-end" backgroundColor={background}>
        {rowMarker}
        {row.spans.map((span, spanIndex) => {
          const attrs = codeTokenAttrs(span.kind);
          return (
            <Text key={spanIndex} color={codeTokenColor(span.kind)} dimColor={attrs.dim ?? false} italic={attrs.italic ?? false}>
              {span.text}
            </Text>
          );
        })}
      </Text>
    );
  }
  // Pad measured in display cells, never `String.length`: CJK/emoji prompts
  // would otherwise leave the bar short.
  const padded = padToBar(`${rowMarker}${row.text}`, row.fillWidth);
  // The prompt's `❯` keeps its own accent run; the body reads in the theme
  // foreground on the tinted bar (Claude Code keeps the typed prompt white).
  if (row.style === "user" && row.marker) {
    return (
      <Text
        color={rowColor(row)}
        dimColor={row.dim}
        bold={row.bold}
        italic={row.italic}
        backgroundColor={background}
        wrap="truncate-end"
      >
        {marker}
        <Text color={C.user} bold>{row.marker}</Text>
        {padded.slice(rowMarker.length)}
      </Text>
    );
  }
  return (
    <Text
      color={rowColor(row)}
      dimColor={row.dim}
      bold={row.bold}
      italic={row.italic}
      backgroundColor={background}
      wrap="truncate-end"
    >
      {padded === "" ? " " : padded}
    </Text>
  );
});

// ─── live activity ───────────────────────────────────────────────────────────

function ActivityRow({
  status,
  streamingText,
  streamingReasoning,
  messages,
  toolById,
  activeToolId,
  pendingPermission,
  turnStartedAt,
  lastStreamAt,
  spinnerMessage,
  todoPanelVisible,
}: {
  status: string;
  streamingText: string;
  streamingReasoning: string;
  messages: ChatMessage[];
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  activeToolId?: string;
  pendingPermission?: PendingPermissionState;
  turnStartedAt?: number;
  lastStreamAt?: number;
  spinnerMessage?: string;
  todoPanelVisible?: boolean;
}): React.ReactElement {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), LOADING_FRAME_MS);
    return () => clearInterval(timer);
  }, []);
  const activity = activityPresentation({
    busy: true,
    status,
    streamingText,
    streamingReasoning,
    messages,
    toolById,
    activeToolId,
    pendingPermission,
    turnStartedAt,
    lastStreamAt,
    spinnerMessage,
    todoPanelVisible,
  }, { now });
  const activityColor = activityRowColor(C.running, C.muted, now, activity?.stalled ?? false, C.error);

  return (
    <Box marginBottom={0} gap={1} flexWrap="nowrap" minWidth={0}>
      <Text color={activityColor} bold>
        {loadingGlyph(now, turnStartedAt)}
      </Text>
      <Text color={activityColor} dimColor wrap="truncate-end">
        {activity ? formatActivity(activity) : statusLabel(status, true)}
      </Text>
    </Box>
  );
}

// ─── main feed ───────────────────────────────────────────────────────────────

type MessageFeedProps = {
  messages: ChatMessage[];
  streamingText: string;
  streamingReasoning?: string;
  /** @deprecated Prefer thinkingMode. Kept for backward compatibility. */
  showThinking?: boolean;
  thinkingMode?: ThinkingDisplayMode;
  expandedThinking?: number[];
  focusedMessageIndex?: number;
  busy?: boolean;
  status?: string;
  pendingPermission?: PendingPermissionState;
  turnStartedAt?: number;
  lastStreamAt?: number;
  /** Active Todo tip rendered inside the single loading row. */
  spinnerMessage?: string;
  /** True while TodoPanel is on screen and already names the active step. */
  todoPanelVisible?: boolean;
  maxMessages?: number;
  /**
   * First transcript index owned by the dynamic frame. Sealed rows already
   * live in the terminal's native scrollback via `<Static>` (inline layout
   * mode) and must not be re-rendered here.
   */
  historyStartIndex?: number;
  /** Document layout: live text renders the full-markdown projection minus streamed rows. */
  documentMode?: boolean;
  /** Rows of the streaming assistant projection already appended to the stream. */
  committedStreamingRows?: number;
  /** Document layout: final assistant rows already frozen before an un-sealable entry. */
  sealedAssistantRows?: readonly PhysicalRow[];
  /** Row texts from the streaming projection already frozen into scrollback. */
  committedAssistantTexts?: readonly string[];
  /** Transcript index of the just-finalized streaming message whose frozen body rows must not re-render in the frame. */
  streamSealPendingIndex?: number;
  /** Rows available for the feed after chrome (header/input/status). */
  availableHeight?: number;
  /** Terminal width used for wrap-aware height estimates. */
  width?: number;
  /**
   * Number of trailing history messages hidden below the viewport.
   * 0 = stick to bottom.
   */
  scrollOffset?: number;
  /** Match Claude Code by leaving clipped history unobstructed. */
  showHistoryHints?: boolean;
  /** Optional per-message height cache shared with the App-level estimates. */
  heightCache?: MessageHeightCache;
  subagentById?: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>;
  subagentRevision?: number;
  subagentChange?: { id: string; index: number; revision: number };
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  toolRevision?: number;
  toolChange?: { id: string; index: number; revision: number };
  activeToolId?: string;
};

/**
 * Memoized: prompt keystrokes re-render the parent (the input store is still
 * subscribed at the App level for autocomplete/layout), and this boundary
 * keeps the transcript/viewport projection — the most expensive subtree —
 * out of that path. All props are reducer state slices or stable refs, so a
 * shallow compare is sound.
 */
export const MessageFeed = React.memo(function MessageFeed(props: MessageFeedProps): React.ReactElement {
  bootProbe("feed-render");
  return MessageFeedInner(props);
});
function MessageFeedInner({
  messages,
  streamingText,
  streamingReasoning = "",
  showThinking = true,
  thinkingMode,
  expandedThinking = [],
  focusedMessageIndex = -1,
  busy = false,
  status = "Thinking…",
  pendingPermission,
  turnStartedAt,
  lastStreamAt,
  spinnerMessage,
  todoPanelVisible = false,
  maxMessages = Number.MAX_SAFE_INTEGER,
  historyStartIndex = 0,
  documentMode = false,
  committedStreamingRows = 0,
  sealedAssistantRows,
  committedAssistantTexts,
  streamSealPendingIndex,
  availableHeight = 20,
  width = 80,
  scrollOffset = 0,
  showHistoryHints = false,
  heightCache,
  subagentById,
  subagentRevision,
  subagentChange,
  toolById,
  toolRevision,
  toolChange,
  activeToolId,
}: MessageFeedProps): React.ReactElement {
  const effectiveMode: ThinkingDisplayMode =
    thinkingMode ?? (showThinking ? "summary" : "hidden");
  void resolveSubagentMessage;

  const viewport = selectMessageViewport({
    messages,
    streamingText,
    streamingReasoning,
    busy,
    thinkingMode: effectiveMode,
    expandedThinking,
    scrollOffset,
    availableHeight,
    width,
    maxMessages,
    focusedMessageIndex,
    historyStartIndex,
    documentMode,
    committedStreamingRows,
    sealedAssistantRows,
    committedAssistantTexts,
    streamSealPendingIndex,
    showHistoryHints,
    cache: heightCache,
    subagentById,
    subagentRevision,
    subagentChange,
    toolById,
    toolRevision,
    toolChange,
  });

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1} width={width} minWidth={0} overflow="hidden">
      {/* Pinned to the newest rows the transcript stays bottom-anchored; the
          surplus rows the wrap-aware frame height may over-reserve are
          absorbed above the visible window so the last message remains
          directly above the input chrome. Scrolled-up windows instead carry
          the surplus below the slice so the visible rows start flush under
          the header. */}
      {viewport.pinnedToBottom ? <Box flexGrow={1} minHeight={0} /> : null}
      {viewport.items.map((item) => {
        if (item.kind === "history_hint") {
          // Show a thin 1-row hint so the user knows more content is available
          // above/below without obstructing the transcript.
          const label = item.direction === "above"
            ? `⌃ ${item.hiddenRows} lines above (PgUp to scroll)`
            : `⌄ ${item.hiddenRows} lines below (PgDn to scroll)`;
          return (
            <Text key={`history-hint-${item.direction}`} color={C.muted} dimColor wrap="truncate-end">
              {label}
            </Text>
          );
        }
        if (item.kind === "busy_status") {
          return (
            <React.Fragment key="busy-status">
              {item.rows.filter((row) => row.key.startsWith("live-gap")).map((row) => (
                <Text key={row.key}> </Text>
              ))}
              <ActivityRow
                status={status}
                streamingText={streamingText}
                streamingReasoning={streamingReasoning}
                messages={messages}
                toolById={toolById}
                activeToolId={activeToolId}
                pendingPermission={pendingPermission}
                turnStartedAt={turnStartedAt}
                lastStreamAt={lastStreamAt}
                spinnerMessage={spinnerMessage}
                todoPanelVisible={todoPanelVisible}
              />
            </React.Fragment>
          );
        }
        // Message / streaming blocks: physical rows are already wrapped and
        // sliced to the exact visible window, so each row renders once with
        // no nested overflow clipping and no negative margins.
        return (
          <React.Fragment key={item.kind === "message" ? item.index : item.kind}>
            {item.rows.map((row) => (
              <PhysicalRowText key={row.key} row={row} marker="" />
            ))}
          </React.Fragment>
        );
      })}
      {/* Scrolled-up windows keep the surplus below the slice so the visible
          rows start flush under the header instead of under a blank band. */}
      {viewport.pinnedToBottom ? null : <Box flexGrow={1} minHeight={0} />}
    </Box>
  );
}

/**
 * Render sealed transcript rows to self-contained ANSI text for the inline
 * layout's native-scrollback bursts. Each line carries its own SGR attributes
 * and a hard reset, so styling never bleeds between rows written raw to the
 * terminal (outside Ink's per-row erase pipeline). The leading space mirrors
 * the dynamic feed's `paddingX={1}`.
 */
export function formatSealedRowsText(rows: readonly PhysicalRow[]): string {
  const lines = rows.map((row) => {
    const marker = row.marker ?? "";
    if (row.spans?.length) {
      const runs = row.spans.map((span) => `${spanCodes(span)}${span.text}`).join("");
      return `\x1b[0m ${marker}${runs}\x1b[0m`;
    }
    // Scrollback must match the Ink frame: the prompt body reads in the theme
    // foreground while its `❯` marker keeps the accent. Raw SGR here, so each
    // run opens its own sequence and the row ends with a hard reset.
    const baseCodes: string[] = [];
    if (row.bold) baseCodes.push("1");
    if (row.italic) baseCodes.push("3");
    if (row.dim) baseCodes.push("2");
    baseCodes.push(hexToAnsi(rowColor(row) ?? C.assistant));
    if (row.background) baseCodes.push(...backgroundCodes(row.background).map(String));
    const base = `\x1b[${baseCodes.filter(Boolean).join(";")}m`;

    const accentMarker = row.style === "user" && marker !== "";
    let head: string;
    if (accentMarker) {
      const markerCodes: string[] = [];
      if (row.bold) markerCodes.push("1");
      if (row.dim) markerCodes.push("2");
      markerCodes.push(hexToAnsi(C.user));
      if (row.background) markerCodes.push(...backgroundCodes(row.background).map(String));
      head = `${base}\x1b[${markerCodes.filter(Boolean).join(";")}m${marker}${base}`;
    } else {
      head = `${base}${marker}`;
    }

    // The pad sits INSIDE the open SGR run so the bar covers the full feed
    // content width; padding after the reset would print untinted.
    const padding = row.fillWidth === undefined
      ? ""
      : " ".repeat(Math.max(0, row.fillWidth - terminalStringWidth(` ${marker}${row.text}`)));
    return `\x1b[0m ${head}${row.text}${padding}\x1b[0m`;
  });
  return `${lines.join("\n")}\n`;
}
