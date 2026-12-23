import { useCallback, useEffect, useMemo, useRef } from "react";
import { MAX_IN_MEMORY_MESSAGES, MAX_PERSISTED_BYTES, MAX_PERSISTED_MESSAGES } from "../session/limits.ts";
export { MAX_IN_MEMORY_MESSAGES } from "../session/limits.ts";
import { importForeignSessionInTui, resumeSessionInTui, type SessionRestoreDeps } from "../session/session-restore.ts";
import { pendingQuestionSnapshotFields, toPersistedTodos } from "../session-serialization.ts";
import { SessionManager } from "../../session-manager.ts";
import type { PersistedSession } from "../../session-store.ts";
import type { PlanCapture } from "../requirement-commands.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { ThinkingMode } from "../../thinking-policy.ts";
import type { AgentMessage } from "../../types.ts";
import type { AgentSessionAppProps } from "../session/props.ts";
import type { TuiState, TuiAction } from "../state.ts";
import type { Dispatch, MutableRefObject } from "react";
import type { PermissionManager } from "../../permissions.ts";
import type { TuiSystemPromptContext } from "../system-prompt.ts";
import { serializeTuiModelConfig } from "../model-isolation.ts";
import { runSessionSwitchWhileForegroundIdle } from "../session/session-switch-guard.ts";

/**
 * Per-message serialized byte sizes, cached by object identity.
 *
 * The persisted snapshot is trimmed by serialized bytes, and message objects
 * are immutable once appended (the loop replaces them on change), so a
 * WeakMap hit is safe. Without this cache every checkpoint re-serialized the
 * entire transcript to measure it — a long session made that O(n) work grow
 * until the TUI stalled.
 */
const messageByteSizesCache = new WeakMap<object, number>();

function messageByteSizes(messages: readonly AgentMessage[]): number[] {
  return messages.map((message) => {
    const cached = messageByteSizesCache.get(message);
    if (cached !== undefined) return cached;
    const size = Buffer.byteLength(JSON.stringify(message), "utf8");
    messageByteSizesCache.set(message, size);
    return size;
  });
}

export type UseSessionPersistenceOptions = {
  cwd: string;
  projectCwd: string;
  agentId: string;
  conversationIdRef: MutableRefObject<string>;
  stateRef: MutableRefObject<TuiState>;
  llmRef: MutableRefObject<LlmConfig>;
  historyRef: MutableRefObject<AgentMessage[]>;
  activeTodosRef: MutableRefObject<TuiState["todoItems"]>;
  planCaptureRef: MutableRefObject<PlanCapture | null>;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  skillNamesRef: MutableRefObject<string[]>;
  thinkingPolicyModeRef: MutableRefObject<ThinkingMode>;
  sessionProvenanceRef: MutableRefObject<Pick<PersistedSession, "parentSessionId" | "forkedFromMessage" | "forkedFromMessageId" | "origin">>;
  workspaceSnapshotRef: MutableRefObject<PersistedSession["workspaceSnapshot"]>;
  dispatch: Dispatch<TuiAction>;
  systemPromptContext: TuiSystemPromptContext;
  getPermissionManager: () => PermissionManager;
  setConversationId: (id: string) => void;
  setLlm: (config: LlmConfig) => void;
  setSkillNames: (names: string[]) => void;
  onWorkspaceChange: AgentSessionAppProps["onWorkspaceChange"];
  startupSessionRequest: AgentSessionAppProps["startupSessionRequest"];
  setInput: (value: string) => void;
};

export function useSessionPersistence(options: UseSessionPersistenceOptions) {
  const {
    cwd, projectCwd, agentId, conversationIdRef, stateRef, llmRef, historyRef,
    activeTodosRef, planCaptureRef, localRoleLlmConfigsRef, skillNamesRef, thinkingPolicyModeRef,
    sessionProvenanceRef, workspaceSnapshotRef, dispatch, systemPromptContext,
    getPermissionManager, setConversationId, setLlm, setSkillNames, onWorkspaceChange,
    startupSessionRequest, setInput,
  } = options;
  const sessionManagerRef = useRef<SessionManager | null>(null);
  const foregroundCommandRunningRef = useRef(false);
  const getSessionManager = useCallback(() => {
    if (!sessionManagerRef.current) {
      sessionManagerRef.current = new SessionManager({ workspaceId: projectCwd, sessionId: conversationIdRef.current });
    }
    return sessionManagerRef.current;
  }, [projectCwd, conversationIdRef]);
  const listSessions = useCallback(() => getSessionManager().list(), [getSessionManager]);

  const setWorkspaceSnapshot = useCallback((snapshot: PersistedSession["workspaceSnapshot"]) => {
    workspaceSnapshotRef.current = snapshot;
  }, [workspaceSnapshotRef]);

  const sessionRestoreDeps = useMemo<SessionRestoreDeps>(() => ({
    cwd, projectCwd, agentId, dispatch, systemPromptContext, stateRef, llmRef,
    historyRef, activeTodosRef, planCaptureRef, localRoleLlmConfigsRef, skillNamesRef,
    thinkingPolicyModeRef, sessionProvenanceRef, workspaceSnapshotRef,
    getSessionManager, getPermissionManager, setConversationId, setWorkspaceSnapshot,
    setLlm, setSkillNames, onWorkspaceChange,
  }), [
    agentId, cwd, dispatch, getPermissionManager, getSessionManager, onWorkspaceChange,
    projectCwd, setConversationId, setLlm, setSkillNames, systemPromptContext,
    stateRef, llmRef, historyRef, activeTodosRef, planCaptureRef, localRoleLlmConfigsRef,
    skillNamesRef, thinkingPolicyModeRef, sessionProvenanceRef, workspaceSnapshotRef,
    setWorkspaceSnapshot,
  ]);

  const resumeSession = useCallback(
    (prefix: string, fork = false) => resumeSessionInTui(sessionRestoreDeps, prefix, fork),
    [sessionRestoreDeps],
  );
  const importForeign = useCallback(
    (source: "claude" | "codex", reference: string) => importForeignSessionInTui(sessionRestoreDeps, source, reference),
    [sessionRestoreDeps],
  );
  const startupSessionHandledRef = useRef(false);
  useEffect(() => {
    if (startupSessionHandledRef.current || !startupSessionRequest?.resume) return;
    startupSessionHandledRef.current = true;
    if (!startupSessionRequest.sessionId && !startupSessionRequest.continueSession && !startupSessionRequest.fork) {
      setInput("/resume");
      return;
    }
    void resumeSession(startupSessionRequest.sessionId ?? "", startupSessionRequest.fork);
  }, [resumeSession, startupSessionRequest, setInput]);
  const resumeSelectedSession = useCallback(async (sessionId: string) => {
    await runSessionSwitchWhileForegroundIdle(
      foregroundCommandRunningRef,
      dispatch,
      setInput,
      () => {
        setInput("");
        return resumeSession(sessionId);
      },
    );
  }, [dispatch, resumeSession, setInput]);

  const sessionSnapshotFields = useCallback((
    modelOverride?: LlmConfig,
    options: { clearPendingQuestion?: boolean } = {},
  ) => {
    const current = stateRef.current;
    const model = modelOverride ?? llmRef.current;
    return {
      id: conversationIdRef.current,
      modelId: `${model.provider}/${model.model}`,
      modelConfig: serializeTuiModelConfig(model),
      subagentModelConfigs: Object.fromEntries(
        Object.entries(localRoleLlmConfigsRef.current).map(([role, config]) => [role, serializeTuiModelConfig(config)]),
      ),
      thinkingLevel: model.thinkingLevel,
      thinkingMode: thinkingPolicyModeRef.current,
      permissionMode: getPermissionManager().getMode(),
      ...(current.pendingModeRequest ? { pendingModeRequest: current.pendingModeRequest } : {}),
      ...pendingQuestionSnapshotFields(current.pendingQuestion, planCaptureRef.current, options),
      skillNames: [...skillNamesRef.current],
      phase: current.phase,
      currentPlan: current.currentPlan,
      todos: toPersistedTodos(activeTodosRef.current),
      todoVersion: current.todoRevision,
      // Persisted so `/tasks hide` survives a restart instead of silently
      // reverting to the compact default.
      todoViewMode: current.todoViewMode,
      cwd,
      ...sessionProvenanceRef.current,
      workspaceSnapshot: workspaceSnapshotRef.current,
    };
  }, [cwd, getPermissionManager, stateRef, llmRef, conversationIdRef, localRoleLlmConfigsRef, thinkingPolicyModeRef, skillNamesRef, activeTodosRef, planCaptureRef, sessionProvenanceRef, workspaceSnapshotRef]);

  const persistSessionSnapshot = useCallback(async (
    messages: AgentMessage[],
    modelConfig?: LlmConfig,
    options?: { clearPendingQuestion?: boolean },
  ) => {
    try {
      workspaceSnapshotRef.current ??= systemPromptContext.workspaceSnapshot;
      const inMemory = messages.length > MAX_IN_MEMORY_MESSAGES ? messages.slice(-MAX_IN_MEMORY_MESSAGES) : messages;
      let trimmed = inMemory.length > MAX_PERSISTED_MESSAGES ? inMemory.slice(-MAX_PERSISTED_MESSAGES) : inMemory;
      // Byte-trim from the tail without serializing the whole transcript
      // repeatedly: the old halving loop re-stringified the full history on
      // every pass, which made each checkpoint O(n) full serializations on
      // the TUI main thread. Per-message sizes are cached across checkpoints,
      // so steady-state trimming costs one pass over cached numbers; the
      // store still serializes the retained tail exactly once when it writes.
      if (trimmed.length > 0) {
        const sizes = messageByteSizes(trimmed);
        let total = 2; // "[" + "]"
        for (const size of sizes) total += size + 1; // + comma
        let drop = 0;
        while (total > MAX_PERSISTED_BYTES && trimmed.length - drop > 1) {
          total -= sizes[drop]! + 1;
          drop += 1;
        }
        if (drop > 0) trimmed = trimmed.slice(drop);
      }
      await getSessionManager().save({ ...sessionSnapshotFields(modelConfig, options), messages: trimmed });
    } catch (error) {
      dispatch({ type: "ADD_NOTICE", title: "Session save failed", text: error instanceof Error ? error.message : String(error) });
    }
  }, [dispatch, getSessionManager, sessionSnapshotFields, systemPromptContext, workspaceSnapshotRef]);

  return {
    sessionManagerRef,
    getSessionManager,
    listSessions,
    resumeSession,
    importForeign,
    resumeSelectedSession,
    persistSessionSnapshot,
    sessionSnapshotFields,
    setWorkspaceSnapshot,
    foregroundCommandRunningRef,
  };
}
