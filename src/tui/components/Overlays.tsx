import React, { useSyncExternalStore } from "react";
import { Box, Text } from "ink";
import { CommandPalette, FileAutocomplete, ModelPicker, SessionPalette } from "./FileAutocomplete.tsx";
import { TUI_COLORS as C } from "../theme.ts";
import { PICKER_SELECTED_MARKER, PICKER_UNSELECTED_MARKER } from "../claude-style.ts";
import { PICKER_HEADING_PREFIX } from "../render-lines.ts";
import {
  pickerHintText,
  pickerIsListMode,
  pickerRangeText,
  pickerTitleText,
  pickerVisibleWindow,
  profileRowText,
} from "../picker-window.ts";
import type { CustomModelSetupState, ModelSetupState, PendingProfileSetup, ProfileListState, ProfileSummary } from "../types.ts";
import { modelSetupLabel, type ModelPickerSection } from "../model-picker.ts";
import type { CommandDef } from "./FileAutocomplete.tsx";
import type { AcMode } from "../input-utils.ts";
import { TodoEditor } from "./TodoEditor.tsx";
import type { TodoEditorState } from "../todo-editor.ts";
import type { PersistedSessionMeta } from "../../session-store.ts";
import type { ResumeMessageCandidate } from "../session-serialization.ts";
import { EffortPicker, effortPickerWidth } from "./EffortPicker.tsx";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import { customModelChoiceOptions } from "../features/model-profile/add-custom-model.ts";
import { MODEL_PROTOCOL_CHOICES } from "../model-protocol-choices.ts";

export type OverlaysProps = {
  acMode: AcMode;
  /** External prompt store; the live text is read here so a keystroke does not re-render the parent. */
  inputStore: import("../input-store.ts").InputStore;
  acIndex: number;
  cmdCandidates: CommandDef[];
  fileCandidates: string[];
  fileFragment: string;
  modelCandidates: string[];
  configuredModelCandidates: ProfileSummary[];
  modelPickerSection: ModelPickerSection;
  modelContextWindows: Record<string, number>;
  modelQuery: string;
  sessionCandidates: PersistedSessionMeta[];
  sessionCommand?: "resume" | "sessions";
  sessionLoading: boolean;
  resumeMessageCandidates?: ResumeMessageCandidate[];
  currentModel: string;
  modelSetup?: ModelSetupState;
  customModelSetup?: CustomModelSetupState;
  pendingProfileSetup?: PendingProfileSetup | null;
  profileListState?: ProfileListState | null;
  pickerItemRows: number;
  width?: number;
  todoEditorState?: TodoEditorState;
  onTodoCancel?: () => void;
  onTodoInput?: (value: string) => void;
  onTodoConfirm?: () => void;
  /** Antigravity-style Effort slider state (acMode === "effort-picker"). */
  effortLevels?: readonly ModelThinkingLevel[];
  effortLabels?: Readonly<Record<ModelThinkingLevel, string>>;
  effortSelectedIndex?: number;
  termWidth?: number;
  onEffortPreview?: (level: ModelThinkingLevel) => void;
  onEffortConfirm?: (level: ModelThinkingLevel) => void;
  onEffortCancel?: () => void;
};

export function Overlays({
  acMode,
  inputStore,
  acIndex,
  cmdCandidates,
  fileCandidates,
  fileFragment,
  modelCandidates,
  configuredModelCandidates,
  modelPickerSection,
  modelContextWindows,
  modelQuery,
  sessionCandidates,
  sessionCommand,
  sessionLoading,
  resumeMessageCandidates = [],
  currentModel,
  modelSetup,
  customModelSetup,
  pendingProfileSetup,
  profileListState,
  pickerItemRows,
  width,
  todoEditorState,
  onTodoCancel,
  onTodoInput,
  onTodoConfirm,
  effortLevels,
  effortLabels,
  effortSelectedIndex = 0,
  termWidth,
  onEffortPreview,
  onEffortConfirm,
  onEffortCancel,
}: OverlaysProps): React.ReactElement | null {
  // Subscribe locally so the parent session view does not re-render on every
  // keystroke; only the picker overlay (and the prompt box) track live text.
  const input = useSyncExternalStore(inputStore.subscribe, inputStore.get, inputStore.get);
  if (acMode === "effort-picker" && effortLevels && effortLabels && onEffortConfirm && onEffortCancel) {
    return (
      <EffortPicker
        levels={effortLevels}
        labels={effortLabels}
        selectedIndex={effortSelectedIndex}
        width={effortPickerWidth(termWidth ?? 80)}
        onConfirm={onEffortConfirm}
        onCancel={onEffortCancel}
        onPreview={onEffortPreview}
      />
    );
  }
  if (todoEditorState && onTodoCancel && onTodoInput && onTodoConfirm) {
    return <TodoEditor state={todoEditorState} onCancel={onTodoCancel} onStateChange={onTodoInput} onConfirm={onTodoConfirm} width={width} />;
  }
  if (!acMode) return null;
  // A very short terminal may have no spare picker rows. Keep the prompt and
  // status chrome visible instead of letting a zero-budget overlay push them
  // off the frame.
  if (pickerItemRows <= 0 && pickerIsListMode(acMode)) return null;

  if (acMode === "command") {
    return (
      <CommandPalette
        filter={input.slice(1)}
        selectedIndex={acIndex}
        candidates={cmdCandidates}
        maxVisible={pickerItemRows}
        width={width}
      />
    );
  }

  if (acMode === "resume-messages") {
    // Windowed like every other picker: an unbounded history list could push
    // the prompt past the last terminal row, which makes Ink clear the screen.
    const { visible, start } = pickerVisibleWindow(resumeMessageCandidates, acIndex, pickerItemRows);
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0} overflow="hidden">
        <Text dimColor wrap="truncate-end">{PICKER_HEADING_PREFIX}{pickerTitleText("resume-messages")}</Text>
        {resumeMessageCandidates.length === 0 && <Text color={C.running}>No selectable messages</Text>}
        {visible.map((candidate, visibleIndex) => {
          const index = start + visibleIndex;
          return (
          <Box key={`${candidate.id ?? candidate.boundary}-${index}`} gap={1} minWidth={0}>
            <Text color={index === acIndex ? C.running : undefined} bold={index === acIndex}>{index === acIndex ? PICKER_SELECTED_MARKER : PICKER_UNSELECTED_MARKER}</Text>
            <Text color={index === acIndex ? C.assistant : C.muted} bold={index === acIndex} wrap="truncate-end">
              {candidate.role}  {candidate.text || "(tool call)"}
            </Text>
          </Box>
          );
        })}
        {resumeMessageCandidates.length > visible.length && (
          <Text dimColor wrap="truncate-end">{pickerRangeText(start, visible.length, resumeMessageCandidates.length)}</Text>
        )}
        <Text dimColor wrap="truncate-end">{pickerHintText("resume-messages")}</Text>
      </Box>
    );
  }

  if (acMode === "session-list" && sessionCommand) {
    return (
      <SessionPalette
        sessions={sessionCandidates}
        selectedIndex={acIndex}
        command={sessionCommand}
        loading={sessionLoading}
        maxVisible={pickerItemRows}
        width={width}
      />
    );
  }

  if (acMode === "workspace-diff-files") {
    const { visible, start } = pickerVisibleWindow(fileCandidates, acIndex, pickerItemRows);
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0} overflow="hidden">
        <Text dimColor wrap="truncate-end">{PICKER_HEADING_PREFIX}Select a changed file</Text>
        {visible.map((candidate, visibleIndex) => {
          const index = start + visibleIndex;
          return (
            <Box key={`${candidate}-${index}`} gap={1} minWidth={0}>
              <Text color={index === acIndex ? C.running : undefined} bold={index === acIndex}>{index === acIndex ? PICKER_SELECTED_MARKER : PICKER_UNSELECTED_MARKER}</Text>
              <Text color={index === acIndex ? C.assistant : C.muted} bold={index === acIndex} wrap="truncate-end">{candidate}</Text>
            </Box>
          );
        })}
        {fileCandidates.length > visible.length && (
          <Text dimColor wrap="truncate-end">{pickerRangeText(start, visible.length, fileCandidates.length)}</Text>
        )}
        <Text dimColor wrap="truncate-end">Enter show diff  ↑↓ navigate  Esc close</Text>
      </Box>
    );
  }

  if (acMode === "file") {
    return (
      <FileAutocomplete
        candidates={fileCandidates}
        selectedIndex={acIndex}
        prefix={fileFragment}
        maxVisible={pickerItemRows}
        width={width}
      />
    );
  }

  if (acMode === "model" || acMode === "model-picker") {
    return (
      <ModelPicker
        candidates={modelCandidates}
        configuredModels={configuredModelCandidates}
        section={modelPickerSection}
        showSections={acMode === "model-picker"}
        contextWindows={modelContextWindows}
        selectedIndex={acIndex}
        query={modelQuery}
        current={currentModel}
        maxVisible={pickerItemRows}
        width={width}
      />
    );
  }

  if (acMode === "model-setup" && modelSetup) {
    const modelLabel = modelSetupLabel(modelSetup.model);
    const selectedProtocol = modelSetup.protocolIndex ?? 0;
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0}>
        <Text color={C.primary} bold wrap="truncate-end">
          {modelSetup.onComplete?.kind?.startsWith("specdev-coder") ? "⚙ Configure spec coder model" : "⚙ Configure model"}
        </Text>
        <Text wrap="truncate-end">Model: {modelLabel}</Text>
        <Text dimColor wrap="truncate-end">Base URL: {modelSetup.field === "baseUrl" ? "editing" : modelSetup.baseUrl}</Text>
        <Text dimColor wrap="truncate-end">API key: {modelSetup.field === "apiKey" ? "editing" : modelSetup.apiKey ? "saved" : "missing"}</Text>
        {modelSetup.field === "protocol" && (
          <Box flexDirection="column" marginTop={1} minWidth={0}>
            <Text color={C.assistant} wrap="truncate-end">Request/response format</Text>
            {MODEL_PROTOCOL_CHOICES.map((choice, index) => {
              const selected = index === selectedProtocol;
              return (
                <Box key={choice.label} gap={1} minWidth={0}>
                  <Text color={selected ? C.running : undefined} bold={selected}>{selected ? PICKER_SELECTED_MARKER : PICKER_UNSELECTED_MARKER}</Text>
                  <Text color={selected ? C.assistant : C.muted} bold={selected} wrap="truncate-end">
                    {choice.label}  {choice.description}
                  </Text>
                </Box>
              );
            })}
            <Text dimColor wrap="truncate-end">↑↓ select  ·  Enter confirm  ·  Esc cancel</Text>
          </Box>
        )}
        <Text color={modelSetup.field === "deleteConfirm" ? C.error : C.muted} wrap="truncate-end">
          {modelSetup.field === "deleteConfirm"
            ? `Delete ${modelLabel}? This cannot be undone.`
            : "Delete"}
        </Text>
        {modelSetup.error && <Text color={C.error} wrap="truncate-end">{modelSetup.error}</Text>}
        <Text dimColor wrap="truncate-end">
          {modelSetup.field === "deleteConfirm"
            ? "y confirm  ·  n or Esc cancel"
            : modelSetup.field === "protocol"
              ? "↑↓ choose API  ·  Enter confirm  ·  Esc cancel"
              : "Enter confirm field  ·  type delete to remove  ·  Esc cancel"}
        </Text>
      </Box>
    );
  }

  if (acMode === "custom-model-setup" && customModelSetup) {
    const choiceOptions = customModelChoiceOptions(customModelSetup);
    const choiceIndex = Math.max(
      0,
      Math.min(customModelSetup.choiceIndex ?? 0, Math.max(0, choiceOptions.length - 1)),
    );
    const choiceTitle = customModelSetup.field === "protocol"
      ? "Default request/response format"
      : customModelSetup.field === "reasoning"
        ? "Reasoning levels?"
        : "Default thinking level";
    const { visible: visibleChoices, start: choiceStart } = pickerVisibleWindow(
      choiceOptions,
      choiceIndex,
      Math.max(1, pickerItemRows),
    );
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0}>
        <Text color={C.primary} bold wrap="truncate-end">Add custom model</Text>
        <Text dimColor wrap="truncate-end">Provider: {customModelSetup.field === "provider" ? "editing" : customModelSetup.provider}</Text>
        <Text dimColor wrap="truncate-end">Base URL: {customModelSetup.field === "baseUrl" ? "editing" : customModelSetup.baseUrl}</Text>
        <Text dimColor wrap="truncate-end">API key: {customModelSetup.field === "apiKey" ? "editing" : "set"}</Text>
        <Text dimColor wrap="truncate-end">Protocol: {customModelSetup.field === "protocol" ? "editing" : customModelSetup.protocol}</Text>
        <Text dimColor wrap="truncate-end">Model id: {customModelSetup.field === "modelId" ? "editing (optional)" : (customModelSetup.modelId || "discover from /models")}</Text>
        <Text dimColor wrap="truncate-end">Reasoning: {customModelSetup.field === "reasoning" ? "editing" : customModelSetup.reasoning ? (customModelSetup.reasoningLevels?.join(", ") || "yes") : "no"}</Text>
        <Text dimColor wrap="truncate-end">Thinking level: {customModelSetup.field === "thinkingLevel" ? "editing" : customModelSetup.thinkingLevel}</Text>
        <Text dimColor wrap="truncate-end">Display name: {customModelSetup.field === "displayName" ? "editing" : (customModelSetup.displayName || customModelSetup.provider)}</Text>
        {customModelSetup.error && <Text color={C.error} wrap="truncate-end">{customModelSetup.error}</Text>}
        {choiceOptions.length > 0 && (
          <Box flexDirection="column" marginTop={1} minWidth={0}>
            <Text color={C.assistant} wrap="truncate-end">{choiceTitle}</Text>
            {visibleChoices.map((option, visibleIndex) => {
              const index = choiceStart + visibleIndex;
              const selected = index === choiceIndex;
              return (
                <Box key={option.value} gap={1} minWidth={0}>
                  <Text color={selected ? C.running : undefined} bold={selected}>{selected ? PICKER_SELECTED_MARKER : PICKER_UNSELECTED_MARKER}</Text>
                  <Text color={selected ? C.assistant : C.muted} bold={selected} wrap="truncate-end">
                    {option.label}{option.description ? `  ${option.description}` : ""}
                  </Text>
                </Box>
              );
            })}
            {choiceOptions.length > visibleChoices.length && (
              <Text dimColor wrap="truncate-end">{pickerRangeText(choiceStart, visibleChoices.length, choiceOptions.length)}</Text>
            )}
            <Text dimColor wrap="truncate-end">↑↓ select  ·  Enter confirm  ·  Esc cancel</Text>
          </Box>
        )}
        {choiceOptions.length === 0 && (
          <Text dimColor wrap="truncate-end">Esc cancel  ·  Enter continue  ·  model id: Enter discovers  ·  reasoning: no/yes/all/list  ·  level: off or an enabled level</Text>
        )}
      </Box>
    );
  }

  if (acMode === "profile-name" && pendingProfileSetup) {
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0}>
        <Text color={C.primary} bold wrap="truncate-end">▣ Save model profile</Text>
        <Text wrap="truncate-end">Model: {pendingProfileSetup.model.provider}/{pendingProfileSetup.model.id}</Text>
        <Text dimColor wrap="truncate-end">Type a profile name  ·  Enter save  ·  Esc skip</Text>
      </Box>
    );
  }

  if (acMode === "profile-list" && profileListState) {
    const { visible, start } = pickerVisibleWindow(profileListState.profiles, profileListState.selectedIndex, pickerItemRows);
    return (
      <Box flexDirection="column" paddingX={2} width={width} minWidth={0}>
        <Text color={C.primary} bold wrap="truncate-end">▣ Model profiles</Text>
        {profileListState.profiles.length === 0 && <Text dimColor wrap="truncate-end">No saved profiles</Text>}
        {visible.map((profile, visibleIndex) => {
          const index = start + visibleIndex;
          return (
            <Text key={profile.name} color={index === profileListState.selectedIndex ? C.assistant : C.muted} wrap="truncate-end">
              {profileRowText(profile, index === profileListState.selectedIndex)}
            </Text>
          );
        })}
        {profileListState.profiles.length > visible.length && (
          <Text dimColor wrap="truncate-end">{pickerRangeText(start, visible.length, profileListState.profiles.length)}</Text>
        )}
        <Text dimColor wrap="truncate-end">{pickerHintText("profile-list")}</Text>
      </Box>
    );
  }

  return null;
}
