import { useCallback, useEffect, useMemo, useRef } from "react";
import { MAX_IN_MEMORY_MESSAGES, MAX_PERSISTED_BYTES, MAX_PERSISTED_MESSAGES } from "../session/limits.ts";
export { MAX_IN_MEMORY_MESSAGES } from "../session/limits.ts";
import { importForeignSessionInTui, resumeSessionInTui, type SessionRestoreDeps } from "../session/session-restore.ts";
import { toPersistedTodos } from "../session-serialization.ts";
import { SessionManager } from "../../session-manager.ts";
import type { PersistedSession } from "../../session-store.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { ThinkingMode } from "../../thinking-policy.ts";
import type { AgentMessage } from "../../types.ts";
import type { AgentSessionAppProps } from "../session/props.ts";
import type { TuiState, TuiAction } from "../state.ts";
import type { Dispatch, MutableRefObject } from "react";
import type { PermissionManager } from "../../permissions.ts";
import type { TuiSystemPromptContext } from "../system-prompt.ts";
import { serializeTuiModelConfig } from "../model-isolation.ts";
import { toPersistedQuestion } from "../../communication/ask-user.ts";

export type UseSessionPersistenceOptions = {
  cwd: string;
  projectCwd: string;
  agentId: string;
  conversationIdRef: MutableRefObject<string>;
  stateRef: MutableRefObject<TuiState>;
  llmRef: MutableRefObject<LlmConfig>;
  historyRef: MutableRefObject<AgentMessage[]>;
  activeTodosRef: MutableRefObject<TuiState["todoItems"]>;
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
    activeTodosRef, localRoleLlmConfigsRef, skillNamesRef, thinkingPolicyModeRef,
    sessionProvenanceRef, workspaceSnapshotRef, dispatch, systemPromptContext,
    getPermissionManager, setConversationId, setLlm, setSkillNames, onWorkspaceChange,
    startupSessionRequest, setInput,
  } = options;
  const sessionManagerRef = useRef<SessionManager | null>(null);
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
    historyRef, activeTodosRef, localRoleLlmConfigsRef, skillNamesRef,
    thinkingPolicyModeRef, sessionProvenanceRef, workspaceSnapshotRef,
    getSessionManager, getPermissionManager, setConversationId, setWorkspaceSnapshot,
    setLlm, setSkillNames, onWorkspaceChange,
  }), [
    agentId, cwd, dispatch, getPermissionManager, getSessionManager, onWorkspaceChange,
    projectCwd, setConversationId, setLlm, setSkillNames, systemPromptContext,
    stateRef, llmRef, historyRef, activeTodosRef, localRoleLlmConfigsRef,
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
  const resumeSelectedSession = useCallback((sessionId: string) => {
    void resumeSession(sessionId);
  }, [resumeSession]);

  const sessionSnapshotFields = useCallback((modelOverride?: LlmConfig) => {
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
      ...(current.pendingQuestion ? { pendingQuestion: toPersistedQuestion(current.pendingQuestion) } : {}),
      skillNames: [...skillNamesRef.current],
      phase: current.phase,
      currentPlan: current.currentPlan,
      todos: toPersistedTodos(activeTodosRef.current),
      todoVersion: current.todoRevision,
      cwd,
      ...sessionProvenanceRef.current,
      workspaceSnapshot: workspaceSnapshotRef.current,
    };
  }, [cwd, getPermissionManager, stateRef, llmRef, conversationIdRef, localRoleLlmConfigsRef, thinkingPolicyModeRef, skillNamesRef, activeTodosRef, sessionProvenanceRef, workspaceSnapshotRef]);

  const persistSessionSnapshot = useCallback(async (messages: AgentMessage[], modelConfig?: LlmConfig) => {
    try {
      workspaceSnapshotRef.current ??= systemPromptContext.workspaceSnapshot;
      const inMemory = messages.length > MAX_IN_MEMORY_MESSAGES ? messages.slice(-MAX_IN_MEMORY_MESSAGES) : messages;
      let trimmed = inMemory.length > MAX_PERSISTED_MESSAGES ? inMemory.slice(-MAX_PERSISTED_MESSAGES) : inMemory;
      let serialized = JSON.stringify(trimmed);
      while (serialized.length > MAX_PERSISTED_BYTES && trimmed.length > 1) {
        trimmed = trimmed.slice(Math.floor(trimmed.length / 2));
        serialized = JSON.stringify(trimmed);
      }
      await getSessionManager().save({ ...sessionSnapshotFields(modelConfig), messages: trimmed });
    } catch (error) {
      dispatch({ type: "ADD_NOTICE", title: "Session save failed", text: error instanceof Error ? error.message : String(error) });
    }
  }, [dispatch, getSessionManager, sessionSnapshotFields, systemPromptContext, workspaceSnapshotRef]);

  return { sessionManagerRef, getSessionManager, listSessions, resumeSession, importForeign, resumeSelectedSession, persistSessionSnapshot, sessionSnapshotFields, setWorkspaceSnapshot };
}
