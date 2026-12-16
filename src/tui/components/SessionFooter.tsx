// Bottom chrome of the per-session frame: approval cards, pending images, the
// todo panel, the prompt container, the status bar, and the panels that take
// over the prompt area (tasks pane, queue popup, MCP details, background logs).
//
// It is presentational: every decision (what Enter means, which panel owns the
// keyboard, what to dispatch) stays in `AgentSessionApp`. Props are grouped by
// concern rather than flattened into one 60-key object so a change to the
// prompt wiring does not churn the panel wiring.

import React from "react";
import { Box, Text } from "ink";
import { AskUserPanel } from "./AskUserPanel.tsx";
import { BgTaskLivePanel } from "./BgTaskLivePanel.tsx";
import { ModeRequestPanel } from "./ModeRequestPanel.tsx";
import { PermissionPanel } from "./PermissionPanel.tsx";
import { PlanApprovalBar } from "./PlanApprovalBar.tsx";
import { PromptArea } from "./PromptArea.tsx";
import { QueuePopup } from "./QueuePopup.tsx";
import { StatusBar } from "./StatusBar.tsx";
import { TasksPane } from "./TasksPane.tsx";
import { TodoPanel } from "./TodoPanel.tsx";
import { TodoRunPanel } from "./TodoRunPanel.tsx";
import { inputContainerBorderColor } from "../input-container.ts";
import { TUI_COLORS as C } from "../theme.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type { PromptInputProps } from "./PromptInput.tsx";
import type { InputStore } from "../input-store.ts";
import type { PendingTodoRunPlan, TuiState } from "../state.ts";
import type { SteeringQueue } from "../steering-queue.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { BgTaskManager } from "../../bg-tasks/manager.ts";
import type { SubagentTaskRegistry } from "../../subagent/task-registry.ts";

/** Details shown by `/mcp`; `null` keeps the panel closed. */
export type McpDetailsView = { title: string; text: string } | null;

export type SessionFooterProps = {
  /** Reducer state the cards and the status bar read. */
  state: TuiState;
  termWidth: number;
  termHeight: number;
  hasInputBorder: boolean;
  pendingTodoRunPlan: PendingTodoRunPlan | undefined;

  prompt: {
    inputStore: InputStore;
    inputEpoch: number;
    inputHistory: PromptInputProps["inputHistory"];
    disableArrowNavigation: boolean;
    onChange: PromptInputProps["onChange"];
    onPasteImage: PromptInputProps["onPasteImage"];
    onTab: PromptInputProps["onTab"];
    onScrollContext: PromptInputProps["onScrollContext"];
    onControlKey: PromptInputProps["onControlKey"];
    onSubmit: PromptInputProps["onSubmit"];
    placeholder: string;
    mask: string | undefined;
    pasteEnabled: boolean;
    editable: boolean;
    focus: boolean;
    queuedCount: number;
    steerCount: number;
    steerDraft: (text: string) => boolean;
  };

  status: {
    modelName: string;
    contextWindow: number;
    queuedCount: number;
    bgTaskCount: number;
    mcpStatus: string | undefined;
    goalStatus?: string;
    goalState?: import("../../goal/index.ts").GoalSnapshot | null;
    goalEnabled?: boolean;
    taskStartedAt?: number;
    thinkingLevel: ModelThinkingLevel;
    cacheReadTokens: number | undefined;
    cacheWriteTokens: number | undefined;
  };

  panels: {
    tasksPaneOpen: boolean;
    sessionId: string;
    subagentRegistry: SubagentTaskRegistry;
    bgManager: BgTaskManager | null;
    queuePopup: { open: boolean; queue: PromptQueue; steering: () => readonly string[]; wakeups: () => readonly string[] };
    mcpDetails: McpDetailsView;
    mcpDetailsScroll: number;
    bgPanelOpen: boolean;
    onCloseTasksPane: () => void;
    onCloseBgPanel: () => void;
  };
};

export function SessionFooter({
  state,
  termWidth,
  termHeight,
  hasInputBorder,
  pendingTodoRunPlan,
  prompt,
  status,
  panels,
}: SessionFooterProps): React.ReactElement {
  const panelWidth = Math.min(80, Math.max(60, termWidth - 4));
  const detailRows = Math.max(1, termHeight - 10);

  return (
    <Box flexDirection="column" flexShrink={0}>
      {state.pendingPermission && <PermissionPanel request={state.pendingPermission} />}
      {state.pendingModeRequest && <ModeRequestPanel request={state.pendingModeRequest} />}
      {state.pendingQuestion && <AskUserPanel question={state.pendingQuestion} />}
      {state.phase === "review" && state.currentPlan && <PlanApprovalBar plan={state.currentPlan} />}
      {pendingTodoRunPlan && <TodoRunPanel plan={pendingTodoRunPlan} width={termWidth} />}

      {state.pendingImages.length > 0 && (
        <Box paddingX={1} gap={1}>
          {state.pendingImages.map((img, idx) => (
            <Text key={idx} color={C.user}>
              🖼️ {img.path.split("/").pop()}
            </Text>
          ))}
        </Box>
      )}

      {/* Todos live in the pinned tail directly above the input row so the
          loading spinner (⟳) and the active step stay side by side while the
          agent is working. Rows are reserved in the feed-height budget. */}
      {(state.todoPlan || state.todoItems) && (
        <TodoPanel plan={state.todoPlan} todos={state.todoItems} viewMode={state.todoViewMode} />
      )}

      <Box
        borderStyle={hasInputBorder ? "round" : undefined}
        borderColor={hasInputBorder
          ? inputContainerBorderColor({
            permissionMode: state.permissionMode,
            busy: state.busy,
            pendingPermission: Boolean(state.pendingPermission),
          })
          : undefined}
        paddingX={1}
        gap={1}
        flexShrink={0}
        width={termWidth}
      >
        <Text color={state.busy ? C.running : C.user} bold>{state.busy ? "⟳" : "❯"}</Text>
        <Box flexGrow={1} minWidth={0}>
          <PromptArea
            inputStore={prompt.inputStore}
            inputEpoch={prompt.inputEpoch}
            inputHistory={prompt.inputHistory}
            disableArrowNavigation={prompt.disableArrowNavigation}
            enhancedEditingEnabled={hasInputBorder}
            onChange={prompt.onChange}
            onPasteImage={prompt.onPasteImage}
            onTab={prompt.onTab}
            onScrollContext={prompt.onScrollContext}
            onControlKey={prompt.onControlKey}
            pasteEnabled={prompt.pasteEnabled}
            editable={prompt.editable}
            focus={prompt.focus}
            mask={prompt.mask}
            onSubmit={prompt.onSubmit}
            placeholder={prompt.placeholder}
          />
          {state.busy && prompt.queuedCount > 0 && <Text color={C.running}>Queue {prompt.queuedCount}</Text>}
          {state.busy && prompt.steerCount > 0 && <Text color={C.running}>Steering {prompt.steerCount}</Text>}
        </Box>
      </Box>

      <StatusBar
        modelName={status.modelName}
        tokenEstimate={state.usedTokens || state.contextTokens}
        contextWindow={status.contextWindow}
        busy={state.busy}
        status={state.status}
        queuedCount={status.queuedCount}
        bgTaskCount={status.bgTaskCount}
        mcpStatus={status.mcpStatus}
        goalStatus={status.goalStatus}
        goalState={status.goalState}
        goalEnabled={status.goalEnabled}
        taskStartedAt={status.taskStartedAt}
        permissionMode={state.permissionMode}
        thinkingLevel={status.thinkingLevel}
        cacheReadTokens={status.cacheReadTokens}
        cacheWriteTokens={status.cacheWriteTokens}
        promptTokens={state.contextTokens}
      />

      {panels.tasksPaneOpen && (
        <>
          <TasksPane
            sessionId={panels.sessionId}
            subagentRegistry={panels.subagentRegistry}
            bgManager={panels.bgManager}
            width={panelWidth}
            height={termHeight}
            onClose={panels.onCloseTasksPane}
          />
          <Box paddingX={1}>
            <Text dimColor>Esc closes the pane and restores the prompt.</Text>
          </Box>
        </>
      )}

      {panels.queuePopup.open && (
        <QueuePopup
          queue={panels.queuePopup.queue}
          steering={panels.queuePopup.steering}
          wakeups={panels.queuePopup.wakeups}
        />
      )}

      {panels.mcpDetails && (
        <>
          <Box flexDirection="column" borderStyle="round" paddingX={1}>
            <Text bold>{panels.mcpDetails.title}</Text>
            <Text>
              {panels.mcpDetails.text
                .split("\n")
                .slice(panels.mcpDetailsScroll, panels.mcpDetailsScroll + detailRows)
                .join("\n")}
            </Text>
          </Box>
          <Box paddingX={1}>
            <Text dimColor>↑/↓ scroll · Esc closes the details and restores the prompt.</Text>
          </Box>
        </>
      )}

      {panels.bgPanelOpen && (
        <>
          <BgTaskLivePanel
            manager={panels.bgManager ?? {
              initialize: async () => {},
              list: async () => [],
              logs: async () => ({ taskId: "", text: "", offset: 0, nextOffset: 0, endOfLog: true }),
              terminate: async () => { throw new Error("Background tasks are unavailable"); },
            }}
            width={panelWidth}
            onClose={panels.onCloseBgPanel}
          />
          <Box paddingX={1}>
            <Text dimColor>Esc closes the panel and restores the prompt.</Text>
          </Box>
        </>
      )}
    </Box>
  );
}
