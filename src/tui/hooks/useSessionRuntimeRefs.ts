// The mutable runtime refs one session owns.
//
// Everything here is a `MutableRefObject` (or a lazily created instance) that
// must stay stable across renders while holding the newest value: the reducer
// state, the dispatch function, the conversation id, the abort controller, the
// transcript history, the stream buffer, and the per-turn capture slots.
//
// They used to be declared inline in the session component, which pushed the
// component body past 200 lines of pure ref plumbing before any behavior
// appeared. They are grouped here because they share one lifecycle:
//
//   - created once per mount,
//   - re-synced at the top of every render (`sync()`),
//   - torn down on unmount (abort the in-flight turn, dispose the stream
//     buffer) so a dead session cannot keep the event loop alive.
//
// Nothing in this hook reads React state reactively; callers pass the current
// values in and read them back through the refs.

import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject } from "react";
import { PermissionManager, type PermissionTurnContext } from "../../permissions.ts";
import type { AgentMessage } from "../../types.ts";
import type { PersistedSession } from "../../session-store.ts";
import type { TuiAction, TuiState } from "../state.ts";
import { TurnEventBuffer } from "../stream-buffer.ts";
import { createTuiAgentHistory } from "../system-prompt.ts";
import { loadThinkingModeFromEnv } from "../../thinking-policy.ts";
import type { PlanCapture } from "../requirement-commands.ts";

/** Permission session id shared by the main turn and subagent turns. */
export const TUI_PERMISSION_SESSION_ID = "tui_session";

export type SessionRuntimeRefs = {
  stateRef: MutableRefObject<TuiState>;
  dispatchRef: MutableRefObject<Dispatch<TuiAction>>;
  conversationIdRef: MutableRefObject<string>;
  setInputRef: MutableRefObject<(value: string) => void>;
  permissionManagerRef: MutableRefObject<PermissionManager | null>;
  getPermissionManagerRef: MutableRefObject<() => PermissionManager>;
  permissionTurnRef: MutableRefObject<PermissionTurnContext | null>;
  planCaptureRef: MutableRefObject<PlanCapture | null>;
  execCaptureRef: MutableRefObject<{ mode: "run" | "retry" } | null>;
  pendingPermissionRef: MutableRefObject<boolean>;
  suppressInputEchoRef: MutableRefObject<boolean>;
  streamBufferRef: MutableRefObject<TurnEventBuffer | null>;
  abortControllerRef: MutableRefObject<AbortController>;
  /** Alias for `abortControllerRef` (keeps the long-standing `abortRef` name). */
  abortRef: MutableRefObject<AbortController>;
  historyRef: MutableRefObject<AgentMessage[]>;
  activeTodosRef: MutableRefObject<TuiState["todoItems"]>;
  thinkingPolicyModeRef: MutableRefObject<ReturnType<typeof loadThinkingModeFromEnv>>;
  sessionProvenanceRef: MutableRefObject<
    Pick<PersistedSession, "parentSessionId" | "forkedFromMessage" | "forkedFromMessageId" | "origin">
  >;
  workspaceSnapshotRef: MutableRefObject<PersistedSession["workspaceSnapshot"]>;
  /** Lazily constructed so the default policy manager is created on demand. */
  getPermissionManager: () => PermissionManager;
};

export type UseSessionRuntimeRefsOptions = {
  state: TuiState;
  dispatch: Dispatch<TuiAction>;
  conversationId: string;
  setInput: (value: string) => void;
  /** Boot prompt context for the initial transcript. */
  systemPromptContext: Parameters<typeof createTuiAgentHistory>[1];
  /** Extra teardown work (e.g. disposing the background-task manager). */
  onUnmount?: () => void;
};

export function useSessionRuntimeRefs(options: UseSessionRuntimeRefsOptions): SessionRuntimeRefs {
  const { state, dispatch, conversationId, setInput, systemPromptContext, onUnmount } = options;

  const stateRef = useRef(state);
  const dispatchRef = useRef(dispatch);
  const conversationIdRef = useRef(conversationId);
  const setInputRef = useRef(setInput);
  const permissionManagerRef = useRef<PermissionManager | null>(null);
  const permissionTurnRef = useRef<PermissionTurnContext | null>(null);
  const planCaptureRef = useRef<PlanCapture | null>(null);
  const execCaptureRef = useRef<{ mode: "run" | "retry" } | null>(null);
  const pendingPermissionRef = useRef(false);
  const suppressInputEchoRef = useRef(false);
  const abortControllerRef = useRef<AbortController>(new AbortController());
  const historyRef = useRef<AgentMessage[]>(createTuiAgentHistory("plan", systemPromptContext));
  const activeTodosRef = useRef<TuiState["todoItems"]>(state.todoItems);
  const thinkingPolicyModeRef = useRef(loadThinkingModeFromEnv());
  const sessionProvenanceRef = useRef<
    Pick<PersistedSession, "parentSessionId" | "forkedFromMessage" | "forkedFromMessageId" | "origin">
  >({});
  const workspaceSnapshotRef = useRef<PersistedSession["workspaceSnapshot"]>(undefined);

  // Buffer deltas per turn so a late provider callback cannot update a newer
  // prompt after the current run has already ended.
  const streamBufferRef = useRef<TurnEventBuffer | null>(null);
  if (!streamBufferRef.current) {
    streamBufferRef.current = new TurnEventBuffer((event) => {
      dispatch({ type: "LOOP_EVENT", event });
    });
  }

  const getPermissionManager = useCallback(() => {
    return permissionManagerRef.current
      ?? (permissionManagerRef.current = new PermissionManager("plan", { allowAsk: true }));
  }, []);

  // Re-sync refs each render (kept out of effects so callbacks that run during
  // the same render see the current values).
  stateRef.current = state;
  activeTodosRef.current = state.todoItems;
  dispatchRef.current = dispatch;
  conversationIdRef.current = conversationId;
  setInputRef.current = setInput;
  pendingPermissionRef.current = Boolean(state.pendingPermission);

  const onUnmountRef = useRef(onUnmount);
  onUnmountRef.current = onUnmount;
  // Unmount teardown: abort the in-flight turn so its LLM request, its request
  // timers and any tool processes do not outlive this session. They keep the
  // Node event loop alive after the UI has gone away.
  useEffect(() => () => {
    abortControllerRef.current.abort("session_unmounted");
    permissionManagerRef.current?.rejectSession(TUI_PERMISSION_SESSION_ID);
    streamBufferRef.current?.dispose();
    onUnmountRef.current?.();
  }, []);

  return {
    stateRef,
    dispatchRef,
    conversationIdRef,
    setInputRef,
    permissionManagerRef,
    getPermissionManagerRef: useRef(getPermissionManager),
    permissionTurnRef,
    planCaptureRef,
    execCaptureRef,
    pendingPermissionRef,
    suppressInputEchoRef,
    streamBufferRef,
    abortControllerRef,
    abortRef: abortControllerRef,
    historyRef,
    activeTodosRef,
    thinkingPolicyModeRef,
    sessionProvenanceRef,
    workspaceSnapshotRef,
    getPermissionManager,
  };
}
