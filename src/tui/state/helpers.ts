// Pure helpers over the TUI state: message shaping, transcript offloading,
// streamed-text accumulation and tool-card updates.
//
// Split out of state.ts so the reducer file is only about transitions. Nothing
// here touches the reducer or the store, which is what makes the split safe:
// these are plain functions over the state shape.

import { contentAsString } from "../../content.ts";
import { isAskUserToolName } from "../../communication/ask-user.ts";
import type { AgentMessage, MessageContent } from "../../types.ts";
import { isTodoRevisionNewer, nextTodoRevision, type TodoItem, type TodoViewMode } from "../../todo.ts";
import { compactText } from "../text-utils.ts";
import { MAX_PERSISTED_MESSAGES } from "../session/limits.ts";
import type { TuiLayoutMode } from "../layout-mode.ts";
import { formatCompletionPromptForDisplay } from "../subagent-prompts.ts";
import type {
  ChatMessage,
  ImageAttachment,
  PendingTodoRunPlan,
  ToolCardState,
  TuiState,
  WorkflowStep,
} from "./types.ts";

function toolTarget(args: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file", "pattern", "command", "cmd"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function toolLabel(name: string, args: Record<string, unknown>): string {
  const target = toolTarget(args);
  return compactText(target ? `${name} ${target}` : name, 48, "…");
}

export function toolPaths(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ["path", "file", "source", "destination", "from", "to"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() && !paths.includes(value.trim())) {
      paths.push(value.trim());
    }
  }
  return paths;
}

export function resultPreview(content: unknown): string {
  if (typeof content === "string") return compactText(content, 180, "…");
  if (Array.isArray(content)) {
    const text = content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join(" ");
    return text ? compactText(text, 180, "…") : "[binary]";
  }
  return "";
}

/** Preserve line breaks for the transcript while keeping unbounded tool
 * output from taking over the frame. Sidebar cards continue using preview(). */
export function resultContent(content: unknown, max = 4000): string {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join("\n");
  }
  const normalized = text.trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

/**
 * Build the initial TUI state.
 *
 * `layoutMode` only feeds the transcript-offload default: the alternate screen
 * has no native scrollback to page back into, so it gets a conservative
 * in-memory cap while the flow layouts keep their historical 0. Callers that
 * do not know the layout (direct reducer tests) get the flow-layout default.
 */
export function createInitialState(modelName: string, layoutMode: TuiLayoutMode = "document"): TuiState {
  return {
    messages: [],
    transcriptOffloadThreshold: resolveTranscriptOffloadThreshold(layoutMode),
    transcriptOffloadNotified: false,
    subagentById: {},
    toolById: {},
    subagentIndexById: {},
    toolIndexById: {},
    subagentRevision: 0,
    toolRevision: 0,
    goal: "",
    taskTitle: "",
    taskStatus: "completed",
    taskStartedAt: undefined,
    taskDurationMs: undefined,
    taskTokens: 0,
    steps: [],
    touchedFiles: [],
    toolCards: [],
    todos: [],
    streamingText: "",
    streamingReasoning: "",
    streamingTextParts: [],
    streamingReasoningParts: [],
    streamRetryCommittedText: undefined,
    streamSealPending: undefined,
    turnStartedAt: undefined,
    lastStreamAt: undefined,
    busy: false,
    status: "Ready",
    modelName,
    usedTokens: 0,
    contextTokens: 0,
    cacheReadTokens: undefined,
    cacheWriteTokens: undefined,
    thinkingMode: "summary",
    permissionMode: "plan",
    pendingPermission: undefined,
    pendingModeRequest: undefined,
    pendingTodoRunPlan: undefined,
    expandedThinking: [],
    focusedMessageIndex: -1,
    pendingImages: [],
    contextCompactions: [],
    scrollOffset: 0,
    explicitScrollIntent: undefined,
    // maxScrollOffset is intentionally absent (undefined) until AgentSessionApp.tsx
    // measures the viewport and dispatches SET_MAX_SCROLL_OFFSET. The
    // reducer falls back to no clamp when it is unset.
    phase: "planning",
    todoPlan: undefined,
    todoItems: undefined,
    todoRevision: 0,
    // Match Claude Code: keep the task list compact during work;
    // users can expand it with Ctrl+T or /tasks expanded.
    todoViewMode: "compact",
    spinnerMessage: undefined,
  };
}

/** Indices of assistant messages that carry reasoning content. */
export function reasoningMessageIndices(messages: ChatMessage[]): number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.kind === "assistant" && msg.reasoning) indices.push(i);
  }
  return indices;
}

/**
 * Project persisted AgentMessage history into the reducer's chat feed.
 *
 * Agent history is the source of truth for the loop; this projection is only
 * presentation state used by the TUI after a session resume. Tool calls are
 * paired with their later tool results by id so resumed conversations retain
 * the same compact activity cards as a live turn.
 */
export function chatMessagesFromAgentHistory(history: readonly AgentMessage[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const toolCards = new Map<string, Extract<ChatMessage, { kind: "tool_call" }>>();

  for (const message of history) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      const text = contentAsString(message.content);
      const displayText = formatCompletionPromptForDisplay(text);
      messages.push({
        kind: "user",
        text,
        ...(displayText ? { displayText } : {}),
      });
      continue;
    }
    if (message.role === "assistant") {
      const text = contentAsString(message.content);
      const toolCalls = message.toolCalls ?? [];
      const reasoning = (message.thinking ?? [])
        .map((part) => part.thinking)
        .filter((thinking) => thinking.trim().length > 0)
        .join("\n");
      // Emit an assistant message when it has text or reasoning. Tool-only
      // and fully empty turns draw no marker row; the tool cards emitted below
      // carry the conversation flow after resume.
      if (text || reasoning) {
        messages.push({ kind: "assistant", text, ...(reasoning ? { reasoning } : {}) });
      }
      for (const call of toolCalls) {
        if (isAskUserToolName(call.name)) continue;
        const card: Extract<ChatMessage, { kind: "tool_call" }> = {
          kind: "tool_call",
          id: call.id,
          name: call.name,
          args: JSON.stringify(call.arguments ?? {}),
          rawArgs: call.arguments ?? {},
          status: "running",
          startedAt: Date.now(),
        };
        messages.push(card);
        toolCards.set(call.id, card);
      }
      continue;
    }
    const card = toolCards.get(message.toolCallId);
    const result = resultPreviewForChat(message.content);
    if (card) {
      card.status = message.isError ? "error" : "done";
      card.result = result;
      card.durationMs = 0;
    } else {
      messages.push({
        kind: "tool_call",
        id: message.toolCallId,
        name: message.name,
        args: "{}",
        rawArgs: {},
        status: message.isError ? "error" : "done",
        result,
        startedAt: Date.now(),
        durationMs: 0,
      });
    }
  }
  return messages;
}

function resultPreviewForChat(content: MessageContent): string {
  // Kept as a small local formatter to avoid importing reducer internals into
  // the persistence layer. The actual content shape is handled defensively.
  if (typeof content === "string") return content.trim().slice(0, 4000);
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join("\n")
      .trim()
      .slice(0, 4000);
  }
  return "";
}

const MAX_STREAMING_PREVIEW_CHARS = 16_000;
const MAX_STREAMING_PARTS = 512; // cap chunk array length to avoid unbounded growth during long streams

export function appendStreamingPreview(previous: string, chunk: string): string {
  if (!chunk) return previous;
  const combined = previous + chunk;
  if (combined.length <= MAX_STREAMING_PREVIEW_CHARS) return combined;
  return `… ${combined.slice(-(MAX_STREAMING_PREVIEW_CHARS - 2))}`;
}

/** Append a chunk to the parts array, capping total length to prevent memory bloat. */
export function appendStreamingParts(previous: string[], chunk: string | undefined): string[] {
  if (!chunk) return previous;
  const next = [...previous, chunk];
  if (next.length > MAX_STREAMING_PARTS) {
    // Drop the oldest half; the newest parts are most useful for the .join() fallback
    return next.slice(next.length - MAX_STREAMING_PARTS / 2);
  }
  return next;
}

export function taskDuration(startedAt?: number): number | undefined {
  return startedAt === undefined ? undefined : Math.max(0, Date.now() - startedAt);
}

/**
 * Parse the explicit `MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` override.
 *
 * Returns `undefined` when the variable is absent or not a non-negative
 * integer, which lets the layout-aware default below decide. `0` is a real
 * value here — it means the user explicitly asked to keep the full transcript
 * resident, so callers must not treat it as "unset".
 */
export function parseTranscriptOffloadOverride(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

/**
 * Default UI transcript cap for layouts that cannot fall back on the
 * terminal's native scrollback.
 *
 * The alternate screen owns its scrollback, so every historical row it can
 * page back to must stay resident. It matches `MAX_PERSISTED_MESSAGES`: the
 * renderer never needs to hold more than the persisted snapshot can restore,
 * and the session origin (first user prompt) is always preserved by
 * `offloadTranscript`.
 */
export const ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT = MAX_PERSISTED_MESSAGES;

/**
 * One-time notice appended when the in-memory transcript is trimmed.
 *
 * Deliberately does not promise the dropped turns are recoverable in full:
 * the persisted snapshot keeps up to `MAX_PERSISTED_MESSAGES`, which may be
 * smaller than the live transcript was.
 */
const OFFLOAD_NOTICE_TITLE = "Transcript window";
const OFFLOAD_NOTICE_TEXT =
  "Older messages were moved out of the in-memory window. The alternate screen keeps a bounded history; resume a saved session to review earlier turns.";

/** The one-time offload notice, if it is present in a transcript. */
function isOffloadNotice(message: ChatMessage): boolean {
  return message.kind === "notice" && message.title === OFFLOAD_NOTICE_TITLE;
}

/**
 * Resolve the in-memory UI transcript cap for a session.
 *
 * Precedence:
 * 1. An explicit `MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` (including 0) always wins.
 * 2. Otherwise the alternate layout gets `ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT`.
 * 3. Flow layouts (document / inline) keep the historical 0 (= no cap), since
 *    the terminal's native scrollback already holds sealed history.
 *
 * Kept pure and parameterized so tests do not depend on module-load-time env
 * reads.
 */
export function resolveTranscriptOffloadThreshold(
  layoutMode: TuiLayoutMode,
  env: Record<string, string | undefined> = process.env,
): number {
  const override = parseTranscriptOffloadOverride(env.MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD);
  if (override !== undefined) return override;
  return layoutMode === "alternate" ? ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT : 0;
}

/**
 * Maximum entries kept in the tool/subagent lookup dictionaries.
 * Stale entries (no longer referenced by state.messages) are pruned first;
 * if still over the cap, the oldest entries are dropped.
 */
const MAX_DICT_ENTRIES = 500;

/** Keep only the most recent compaction records; older ones are presentation-only. */
const MAX_CONTEXT_COMPACTIONS = 50;

/**
 * Offload the oldest transcript entries from memory once the transcript grows
 * past `threshold`. Offloaded messages stay in the persisted session snapshot,
 * so rewind/fork/restore still reach them; only the in-memory live transcript
 * drops them. This bounds memory WITHOUT truncating the scrollback the user can
 * page through (that would re-introduce the old "stuck after 500 messages"
 * behaviour). Returns the same array unchanged when offload is disabled
 * (`threshold <= 0`) or not yet hit.
 *
 * `threshold` is the session's resolved `transcriptOffloadThreshold`. The
 * retained window is `threshold` tail entries plus, when the origin prompt
 * falls outside it, that one extra message.
 */
export function offloadTranscript(
  messages: readonly ChatMessage[],
  threshold: number,
): ChatMessage[] {
  if (threshold <= 0) return messages as ChatMessage[];
  if (messages.length <= threshold) return messages as ChatMessage[];
  const keepFrom = messages.length - threshold;
  const firstUserIdx = messages.findIndex((m) => m.kind === "user");
  const offloaded: ChatMessage[] = [];
  // Always preserve the first user message (goal prompt) even if it falls
  // outside the retained window, so the conversation origin stays reachable.
  if (firstUserIdx >= 0 && firstUserIdx < keepFrom) {
    offloaded.push(messages[firstUserIdx]!);
  }
  offloaded.push(...messages.slice(keepFrom));
  return offloaded;
}

/**
 * The transcript entry `ADD_NOTICE` appends.
 *
 * Exported so callers that need to plan against the post-notice transcript
 * (transcript search scroll targeting) build the exact same message the
 * reducer will, instead of duplicating the shape and drifting from it.
 */
export function noticeMessage(title: string | undefined, text: string): ChatMessage {
  return {
    kind: "notice",
    text,
    ...(title ? { title } : {}),
  };
}

/**
 * Trim the in-memory transcript to its session window and prune the
 * tool/subagent lookup dictionaries that no longer reference a retained
 * message.
 *
 * The window is `state.transcriptOffloadThreshold`: flow layouts keep 0 (no
 * trim, the terminal's scrollback holds sealed history) while the alternate
 * screen gets a bounded default. The persisted snapshot still holds the
 * dropped turns, so this bounds renderer memory without destroying the
 * session; the first trim appends a one-time notice explaining that.
 */
export function pruneTranscriptAndDictionaries(state: TuiState): TuiState {
  const capActiveRecords = <T extends { status?: string }>(dict: Record<string, T>): Record<string, T> => {
    const keys = Object.keys(dict);
    if (keys.length <= MAX_DICT_ENTRIES) return dict;
    const running = keys.filter((key) => dict[key]?.status === "running");
    const rest = keys.filter((key) => dict[key]?.status !== "running");
    const keep = [
      ...running,
      ...rest.slice(Math.max(0, rest.length - Math.max(0, MAX_DICT_ENTRIES - running.length))),
    ];
    return Object.fromEntries(keep.map((key) => [key, dict[key]])) as Record<string, T>;
  };
  const capArray = <T>(items: T[]): T[] =>
    items.length <= MAX_DICT_ENTRIES ? items : items.slice(-MAX_DICT_ENTRIES);
  const capCompactions = (items: TuiState["contextCompactions"]): TuiState["contextCompactions"] =>
    items.length > MAX_CONTEXT_COMPACTIONS ? items.slice(-MAX_CONTEXT_COMPACTIONS) : items;
  /**
   * Bound an index map without dropping a still-running card: a long-running
   * tool can outlive hundreds of short calls, and losing its index would make
   * its eventual `tool_end` unable to update the card.
   */
  const capIndexMap = <T extends Record<string, number>>(
    dict: T,
    messages: readonly ChatMessage[],
  ): T => {
    const keys = Object.keys(dict);
    if (keys.length <= MAX_DICT_ENTRIES) return dict;
    const isRunning = (key: string): boolean => {
      const message = messages[dict[key] ?? -1];
      return (message?.kind === "tool_call" || message?.kind === "subagent_call")
        && message.status === "running";
    };
    const running = keys.filter(isRunning);
    const rest = keys.filter((key) => !isRunning(key));
    const keep = [
      ...running,
      ...rest.slice(Math.max(0, rest.length - Math.max(0, MAX_DICT_ENTRIES - running.length))),
    ];
    return Object.fromEntries(keep.map((key) => [key, dict[key]])) as T;
  };

  // Fast path: flow layouts keep the full transcript in memory, so every
  // tool/message event used to walk the whole history to rebuild lookup maps.
  // The reducer maintains those maps incrementally for appends and in-place
  // updates; only offloading (threshold > 0) can drop entries and force a
  // rebuild. Cap the long-lived arrays/dictionaries here so a long session
  // cannot grow them without bound.
  if (
    state.transcriptOffloadThreshold <= 0
    || state.messages.length <= state.transcriptOffloadThreshold
  ) {
    const subagentById = capActiveRecords(state.subagentById);
    const toolById = capActiveRecords(state.toolById);
    // Index maps are keyed by the same ids as the dictionaries. Without the
    // same cap a flow-layout session keeps one entry per tool call forever,
    // even though the cards themselves were already bounded.
    const subagentIndexById = capIndexMap(state.subagentIndexById, state.messages);
    const toolIndexById = capIndexMap(state.toolIndexById, state.messages);
    const steps = capArray(state.steps);
    const toolCards = capArray(state.toolCards);
    const contextCompactions = capCompactions(state.contextCompactions);
    if (
      subagentById === state.subagentById
      && toolById === state.toolById
      && subagentIndexById === state.subagentIndexById
      && toolIndexById === state.toolIndexById
      && steps === state.steps
      && toolCards === state.toolCards
      && contextCompactions === state.contextCompactions
    ) {
      return state;
    }
    return {
      ...state,
      subagentById,
      toolById,
      subagentIndexById,
      toolIndexById,
      steps,
      toolCards,
      contextCompactions,
    };
  }

  const retained = offloadTranscript(state.messages, state.transcriptOffloadThreshold);
  const trimmed = retained !== state.messages;
  // Tell the user once when history leaves the in-memory window. The notice is
  // appended (never prepended) so retained message indices stay stable; the
  // persisted snapshot still holds the dropped turns, which is why the copy
  // points at resuming a saved session instead of claiming they are gone.
  const existingNotice = state.messages.find(isOffloadNotice);
  const shouldNotify = trimmed && !state.transcriptOffloadNotified;
  // Pin the notice across later trims. It sits at the tail, so a busy session
  // would otherwise push it out of the retained window and the user would
  // never see the one explanation for the missing history. When it survived
  // the trim it stays exactly where it was; only a dropped copy is re-added.
  let messages: ChatMessage[] = retained;
  if (trimmed && shouldNotify) {
    messages = [
      ...retained.filter((message) => !isOffloadNotice(message)),
      { kind: "notice", title: OFFLOAD_NOTICE_TITLE, text: OFFLOAD_NOTICE_TEXT },
    ];
  } else if (trimmed && existingNotice && !retained.some(isOffloadNotice)) {
    messages = [...retained, existingNotice];
  }
  const { subagent, tools } = messageIndices(messages);
  const subagentById = Object.fromEntries(
    Object.entries(state.subagentById).filter(([id]) => id in subagent),
  );
  const toolById = Object.fromEntries(
    Object.entries(state.toolById).filter(([id]) => id in tools),
  );
  const subagentIndexById = subagent;
  const toolIndexById = tools;
  // Offloading drops entries from the HEAD, so every stored message index
  // shifts. The origin prompt is prepended back, which makes the shift
  // non-uniform: `newIndex = oldIndex - droppedCount` is wrong. Rebuild the
  // mapping from object identity instead — transcript entries are stable
  // objects, and `offloadTranscript` only ever removes or prepends references
  // it already holds.
  const remapped = trimmed
    // Map against the final array, not `retained`: filtering a stale notice
    // out (or appending a new one) can shift positions, and identity mapping
    // must see the same layout the reducer is about to publish.
    ? remapTranscriptIndices(state, messages)
    : undefined;

  return {
    ...state,
    messages,
    subagentById: capActiveRecords(subagentById),
    toolById: capActiveRecords(toolById),
    subagentIndexById,
    toolIndexById,
    ...(remapped ?? {}),
    ...(shouldNotify ? { transcriptOffloadNotified: true } : {}),
    // steps and toolCards are keyed by tool id; drop entries no longer in messages
    steps: capArray(state.steps.filter((step) => step.id in tools)),
    toolCards: capArray(state.toolCards.filter((card) => card.id in tools)),
    // Cap the compaction log to prevent unbounded growth on very long sessions.
    contextCompactions: capCompactions(state.contextCompactions),
  };
}

/**
 * Translate index-based view state onto a transcript that was trimmed from
 * the front.
 *
 * The retained array is `[originPrompt?, ...tail]`, so an old index cannot be
 * shifted arithmetically: the origin prompt may jump from index 0 to 0 while
 * everything else moves by `droppedCount`, and a message that was dropped has
 * no successor. Identity mapping keeps this correct without assuming how
 * `offloadTranscript` lays out the result.
 *
 * Returns only the fields that actually changed, so a prune that does not
 * trim does not allocate (callers spread the result).
 */
function remapTranscriptIndices(
  state: TuiState,
  messages: readonly ChatMessage[],
): Partial<Pick<TuiState, "expandedThinking" | "focusedMessageIndex" | "subagentChange" | "toolChange">> {
  const indexByMessage = new Map<ChatMessage, number>();
  messages.forEach((message, index) => indexByMessage.set(message, index));

  const remap = (index: number): number | undefined => {
    if (!Number.isInteger(index) || index < 0 || index >= state.messages.length) return undefined;
    return indexByMessage.get(state.messages[index]!);
  };

  const expandedThinking = state.expandedThinking
    .map(remap)
    .filter((index): index is number => index !== undefined);
  // Collapse duplicates (two old indices can only collide if the same object
  // appears twice in the transcript) and keep the sorted-unique invariant the
  // reducer relies on.
  const uniqueExpanded = [...new Set(expandedThinking)].sort((a, b) => a - b);
  const focusedMessageIndex = state.focusedMessageIndex >= 0
    ? remap(state.focusedMessageIndex) ?? -1
    : state.focusedMessageIndex;

  const remapChange = <T extends { index: number }>(change: T | undefined): T | undefined => {
    if (!change) return undefined;
    const index = remap(change.index);
    return index === undefined ? undefined : { ...change, index };
  };
  const subagentChange = remapChange(state.subagentChange);
  const toolChange = remapChange(state.toolChange);

  const next: Partial<Pick<TuiState, "expandedThinking" | "focusedMessageIndex" | "subagentChange" | "toolChange">> = {};
  if (!sameNumbers(uniqueExpanded, state.expandedThinking)) next.expandedThinking = uniqueExpanded;
  if (focusedMessageIndex !== state.focusedMessageIndex) next.focusedMessageIndex = focusedMessageIndex;
  // Dropping a change marker is a real change: leaving the stale index in
  // place would make the viewport cache repair patch the wrong block.
  if (!sameChange(state.subagentChange, subagentChange)) next.subagentChange = subagentChange;
  if (!sameChange(state.toolChange, toolChange)) next.toolChange = toolChange;
  return next;
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameChange(
  before: { index: number; revision: number } | undefined,
  after: { index: number; revision: number } | undefined,
): boolean {
  if (!before || !after) return before === after;
  return before.index === after.index && before.revision === after.revision;
}

export function todoSpinnerMessage(todos: readonly TodoItem[]): string | undefined {
  const activeTodo = todos.find((todo) => todo.status === "in_progress");
  return activeTodo ? `▶ ${activeTodo.activeForm}` : undefined;
}

export function messageIndices(messages: readonly ChatMessage[]): {
  subagent: Record<string, number>;
  tools: Record<string, number>;
} {
  const subagent: Record<string, number> = {};
  const tools: Record<string, number> = {};
  for (let position = 0; position < messages.length; position++) {
    const message = messages[position];
    if (message?.kind === "subagent_call") subagent[message.id] = position;
    else if (message?.kind === "tool_call") tools[message.id] = position;
  }
  return { subagent, tools };
}

export function resolveSubagentMessage(
  message: ChatMessage,
  subagentById: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>>,
): ChatMessage {
  return message.kind === "subagent_call" ? subagentById[message.id] ?? message : message;
}

export function resolveTranscriptMessage(
  message: ChatMessage,
  subagentById: Readonly<Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>> = {},
  toolById: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>> = {},
): ChatMessage {
  if (message.kind === "subagent_call") return subagentById[message.id] ?? message;
  if (message.kind === "tool_call") return toolById[message.id] ?? message;
  return message;
}

export function updateSubagentMessage(
  state: TuiState,
  id: string,
  update: (message: Extract<ChatMessage, { kind: "subagent_call" }>) => Extract<ChatMessage, { kind: "subagent_call" }>,
): TuiState {
  const position = state.subagentIndexById[id];
  if (position === undefined) return state;
  const base = state.messages[position];
  if (!base || base.kind !== "subagent_call") return state;
  const current = state.subagentById[id] ?? base;
  const next = update(current);
  if (next === current) return state;
  // The transcript keeps a stable card object for compatibility with callers
  // that inspect `state.messages` directly. Only the normalized overlay map is
  // replaced, so the large transcript array is never copied on this hot path.
  Object.assign(base, next);
  const revision = state.subagentRevision + 1;
  const updated: TuiState = {
    ...state,
    subagentById: { ...state.subagentById, [id]: next },
    subagentRevision: revision,
    subagentChange: { id, index: position, revision },
  };
  // Hot-path lifecycle updates never copy the transcript array: the overlay
  // maps hold the normalized state, and pruning is deferred to the append
  // sites (USER_MESSAGE, tool_start, done, CONTINUE_TURN).
  return updated;
}

export function updateToolMessage(
  state: TuiState,
  id: string,
  update: (message: Extract<ChatMessage, { kind: "tool_call" }>) => Extract<ChatMessage, { kind: "tool_call" }>,
): TuiState {
  const position = state.toolIndexById[id];
  if (position === undefined) return state;
  const base = state.messages[position];
  if (!base || base.kind !== "tool_call") return state;
  const current = state.toolById[id] ?? base;
  const next = update(current);
  if (next === current) return state;
  // Preserve direct `state.messages` readers while avoiding a transcript copy.
  Object.assign(base, next);
  const revision = state.toolRevision + 1;
  return {
    ...state,
    toolById: { ...state.toolById, [id]: next },
    toolRevision: revision,
    toolChange: { id, index: position, revision },
    activeToolId: next.status === "running" ? id : state.activeToolId === id ? undefined : state.activeToolId,
  };
}
