// Domain-grouped handlers for the slash-command cascade.
//
// Split out of `runCommandCascade` (command-cascade.ts), whose single 500-line
// `if` chain interleaved five command families. The original sequential order
// is preserved by the dispatcher in command-cascade.ts; each handler here
// returns `HANDLED`/a result when it consumed the input, or `undefined` to
// fall through to the next family — byte-for-byte the same early-return
// semantics as the inline chain it came from.
//
// Behavior is locked by test/tui-command-cascade.test.ts (27 assertions over
// dispatches, input mutations, refs, and callback calls), added before this
// split was written.

import { randomUUID } from "node:crypto";
import { findExactModelReferenceMatch, getAllModels } from "../../models.ts";
import { switchLlmModel } from "../../llm/index.ts";
import { getThinkingLevelChoices } from "../../think-intensity.ts";
import { isAddCustomModelRow } from "../model-picker.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import { loadProfileStore, removeProfile } from "../../profile-store.ts";
import { resolveToolProvider } from "../../tools/types.ts";
import { initAgentMd } from "../../init-agent-md.ts";
import { applySkillCommand } from "../../skills/index.ts";
import { GitWorkflow } from "../../git/workflow.ts";
import { formatMcpStatusDetails } from "../../mcp/status.ts";
import type { CommandCascadeContext, CascadeResult } from "./command-cascade.ts";
import type { PlanOverrideResult } from "../plan-commands.ts";
import { serializeTuiModelConfig } from "../model-isolation.ts";
import { bgTaskStatusGlyph } from "../bg-task-status-color.ts";
import { parseBackgroundTaskCommand, parseBackgroundSubagentCommand, parseSlashCommand, parseUnknownSlashCommand } from "../slash-commands.ts";
import { parseInitCommand } from "../init-command.ts";
import { parseTodoCommand, todoViewModeForCommand } from "../todo-commands.ts";
import { parseCopyCommand } from "../copy-text.ts";
import {
  isBareTranscriptSearchCommand,
  parseTranscriptSearchCommand,
  planTranscriptSearch,
  TRANSCRIPT_SEARCH_NOTICE_TITLE,
} from "../transcript-search.ts";
import { loadImageAttachment } from "../image-attachments.ts";
import { expandKnownPromptCommand, loadPromptCommandsForCwd, promptCommandDefs } from "../prompt-commands.ts";
import { parseForeignResumeCommand, parseResumeCommand } from "../session-serialization.ts";
import { createTuiAgentHistory } from "../system-prompt.ts";
import { KNOWN_SLASH_COMMAND_NAMES } from "../slash-commands.ts";
import { SLASH_COMMANDS } from "../components/FileAutocomplete.tsx";
import { parseModelCommand, modelSubmitNeedsSetup } from "../model-command.ts";
import { parsePlanTurnOverride } from "../plan-commands.ts";
import { loadPlanDocument } from "../../plan/index.ts";
import { parseRequirementCommand, runSpecCommand } from "../requirement-commands.ts";
import { runSpecContinueCommand } from "../requirement-continue.ts";
import { applyTheme, persistThemeName, formatThemeListText, activeThemeName } from "../theme.ts";
import { expandAtRefsText } from "../../at-refs.ts";

/** Re-exported so command-cascade.ts keeps its existing public surface. */
export { HANDLED } from "./command-cascade.ts";

type CascadeHandler = (
  ctx: CommandCascadeContext,
  trimmed: string,
) => Promise<CascadeResult | undefined>;

/**
 * `/bg` task text is user-typed: expand @file/@folder references with the
 * same shared core expander as every other prompt boundary, so a
 * `/bg investigate @src/foo` starts with the content inline.
 */
async function expandCommandAtRefs(text: string, ctx: CommandCascadeContext): Promise<string> {
  return expandAtRefsText(text, ctx.cwd);
}

/**
 * Session lifecycle: foreign-transcript import, CLI resume, and the session
 * list overlay trigger. First in the cascade — resume commands must win over
 * any later family.
 */
export const handleSessionCommands: CascadeHandler = async (ctx, trimmed) => {
  const { setInput, importForeign, resumeSession } = ctx;

  const foreignResume = parseForeignResumeCommand(trimmed);
  if (foreignResume) {
    setInput("");
    await importForeign(foreignResume.source, foreignResume.reference);
    return { handled: true };
  }
  const resumeCommand = parseResumeCommand(trimmed);
  if (resumeCommand) {
    setInput("");
    if (resumeCommand.prefix) {
      await resumeSession(resumeCommand.prefix);
    } else {
      setInput("/resume");
    }
    return { handled: true };
  }
  if (trimmed === "/sessions") {
    setInput("/sessions");
    return { handled: true };
  }
  return undefined;
};

/** Background tasks: sending input to a task, listing, and pane toggles. */
export const handleBackgroundCommands: CascadeHandler = async (ctx, trimmed) => {
  const {
    setInput,
    dispatch,
    getBgManager,
    refreshBgTaskCount,
    setBgPanelOpen,
    setTasksPaneOpen,
    setAcMode,
    launchBackgroundTask,
  } = ctx;

  // /bg <task> — run a read-only research sub-agent in the background. The
  // result is delivered back into this session automatically by the existing
  // completion auto-wake, so the foreground stays free the whole time.
  const backgroundSubagent = parseBackgroundSubagentCommand(trimmed);
  if (backgroundSubagent !== undefined) {
    setInput("");
    if (backgroundSubagent.task === null) {
      dispatch({ type: "ADD_NOTICE", title: "Background task", text: "Usage: /bg <task> — run a read-only research task in the background; its result is delivered here when it finishes." });
      return { handled: true };
    }
    if (!launchBackgroundTask) {
      dispatch({ type: "ADD_NOTICE", title: "Background task", text: "Background sub-agents are unavailable in this session." });
      return { handled: true };
    }
    const outcome = await launchBackgroundTask(await expandCommandAtRefs(backgroundSubagent.task, ctx));
    if (outcome.error) {
      dispatch({ type: "ADD_NOTICE", title: "Background task failed", text: outcome.error });
    } else {
      dispatch({
        type: "ADD_NOTICE",
        title: "Background task started",
        text: `Running a read-only research task in the background; its result is delivered here automatically when it finishes. Track it in /tasks-pane, or stop it with subagent_kill.${outcome.taskId ? ` Task: ${outcome.taskId}.` : ""}`,
      });
    }
    return { handled: true };
  }

  const backgroundTaskCommand = parseBackgroundTaskCommand(trimmed);
  if (backgroundTaskCommand) {
    setInput("");
    const manager = getBgManager();
    if (!manager) {
      dispatch({ type: "ADD_NOTICE", title: "Background tasks", text: "Background tasks are unavailable in this session." });
      return { handled: true };
    }
    try {
      await manager.initialize();
      const matches = (await manager.list()).filter((task) => task.taskId.startsWith(backgroundTaskCommand.reference));
      if (matches.length !== 1) {
        dispatch({
          type: "ADD_NOTICE",
          title: "Background tasks",
          text: matches.length === 0
            ? `No task matches ${backgroundTaskCommand.reference}.`
            : `Task reference ${backgroundTaskCommand.reference} is ambiguous: ${matches.map((task) => task.taskId).join(", ")}`,
        });
        return { handled: true };
      }
      await manager.send(matches[0]!.taskId, { text: backgroundTaskCommand.text, enter: true });
      dispatch({ type: "ADD_NOTICE", title: "Background task", text: `Input sent to ${matches[0]!.taskId}.` });
    } catch (error) {
      dispatch({
        type: "ADD_NOTICE",
        title: "Background task input failed",
        text: error instanceof Error ? error.message : String(error),
      });
    }
    return { handled: true };
  }

  if (trimmed === "/bg-tasks") {
    setBgPanelOpen(true);
    const manager = getBgManager();
    if (!manager) {
      dispatch({
        type: "ADD_NOTICE",
        title: "Background tasks",
        text: process.env.MINI_AGENT_BG_TASKS === "0" || process.env.MINI_AGENT_BG_TASKS === "false"
          ? "Background tasks are disabled (MINI_AGENT_BG_TASKS=0)."
          : "Background tasks are unavailable in this session.",
      });
      setInput("");
      return { handled: true };
    }
    try {
      await manager.initialize();
      const tasks = await manager.list();
      if (tasks.length === 0) {
        dispatch({ type: "ADD_NOTICE", title: "Background tasks", text: "No background tasks started yet." });
      } else {
        const lines = tasks.map((task) => {
          const duration = task.durationMs !== undefined ? ` · ${Math.round(task.durationMs / 1000)}s` : "";
          const exit = task.exitCode !== null && task.exitCode !== undefined ? ` · exit ${task.exitCode}` : "";
          return `${bgTaskStatusGlyph(task.status)} ${task.status.padEnd(10)} ${task.taskId.slice(0, 8)}  ${task.name}${duration}${exit}`;
        });
        dispatch({
          type: "ADD_NOTICE",
          title: `Background tasks (${tasks.length})`,
          text: lines.join("\n"),
        });
      }
      void refreshBgTaskCount();
    } catch (error) {
      dispatch({
        type: "ADD_NOTICE",
        title: "Background tasks",
        text: error instanceof Error ? error.message : String(error),
      });
    }
    setInput("");
    return { handled: true };
  }
  // /tasks-pane opens the per-session tasks pane. /tasks remains the todo
  // runner (/tasks run --parallel), so the pane command is separate.
  if (trimmed === "/tasks-pane") {
    setTasksPaneOpen(true);
    setAcMode(null);
    setInput("");
    return { handled: true };
  }
  return undefined;
};

/** Local, model-free utilities: mcp, exit, clear, context, todos view,
 *  images, copy, help, skills. */
export const handleLocalCommands: CascadeHandler = async (ctx, trimmed) => {
  const {
    cwd,
    state,
    dispatch,
    setInput,
    termWidth,
    feedHeight,
    getSealedStaticCount,
    llm,
    historyRef,
    activeTodosRef,
    localRoleLlmConfigsRef,
    pendingImagesRef,
    skillNamesRef,
    thinkingPolicyModeRef,
    sessionProvenanceRef,
    workspaceSnapshotRef,
    planCaptureRef,
    execCaptureRef,
    sessionManagerRef,
    mcpStatuses,
    mcpTools,
    setMcpDetails,
    allToolsRef,
    modelContextWindows,
    systemPromptContext,
    getPermissionManager,
    getSessionManager,
    copyResolvedText,
    addPendingImageRef,
    handlePasteImageRef,
    setSkillNames,
    setConversationId,
    exit,
  } = ctx;

  let commandInput = trimmed;
  if (/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(trimmed) && /@/.test(trimmed)) {
    commandInput = await expandCommandAtRefs(trimmed, ctx);
  }

  if (/^\/mcp(?:\s+.*)?$/i.test(trimmed)) {
    const command = parseSlashCommand(trimmed);
    if (command?.cmd === "mcp") {
      let text: string;
      try {
        const tools = command.serverId
          ? mcpTools?.() ?? resolveToolProvider(allToolsRef.current)
          : [];
        text = formatMcpStatusDetails(
          mcpStatuses?.(),
          tools,
          command.serverId,
        );
      } catch {
        text = "Unable to read MCP status in this session.";
      }
      setMcpDetails({ title: command.serverId ? `MCP ${command.serverId}` : "MCP status", text });
    } else {
      setMcpDetails({ title: "MCP status", text: "Usage: /mcp [server]" });
    }
    setInput("");
    return { handled: true };
  }
  if (trimmed === "/exit" || trimmed === "/quit") { exit(); return { handled: true }; }
  if (trimmed === "/clear") {
    historyRef.current = createTuiAgentHistory(getPermissionManager().getMode(), systemPromptContext);
    pendingImagesRef.current = [];
    dispatch({ type: "RESET" });
    setInput("");
    // Generate new conversation ID for fresh session
    const nextSessionId = randomUUID();
    sessionManagerRef.current?.newSession(nextSessionId);
    localRoleLlmConfigsRef.current = {};
    const nextLlm = ctx.llmRef.current;
    void getSessionManager().save({
      id: nextSessionId,
      modelId: `${nextLlm.provider}/${nextLlm.model}`,
      modelConfig: serializeTuiModelConfig(nextLlm),
      thinkingLevel: nextLlm.thinkingLevel,
      thinkingMode: thinkingPolicyModeRef.current,
      permissionMode: getPermissionManager().getMode(),
      cwd,
      messages: historyRef.current,
    }).catch((error) => dispatch({
      type: "ADD_NOTICE",
      title: "Session save failed",
      text: error instanceof Error ? error.message : String(error),
    }));
    sessionProvenanceRef.current = {};
    workspaceSnapshotRef.current = undefined;
    activeTodosRef.current = undefined;
    setConversationId(nextSessionId);
    return { handled: true };
  }
  if (trimmed === "/context") {
    const compactions = state.contextCompactions;
    const tokenEst = state.contextTokens;
    const ctxWindow = modelContextWindows[state.modelName] ?? llm.contextWindow ?? 128000;
    const pct = ctxWindow > 0 ? Math.round(tokenEst / ctxWindow * 100) : 0;
    const lines = [
      `Context usage: ${tokenEst} / ${ctxWindow} tokens (${pct}%)`,
      '',
    ];
    if (compactions.length === 0) {
      lines.push('No compaction history (context is below the threshold)');
    } else {
      lines.push(`Compacted ${compactions.length} times:`);
      for (const c of compactions.slice(-5)) {
        lines.push(`  turn${c.turn}: ${c.before} → ${c.after} (${c.reason})`);
      }
    }
    dispatch({ type: "ADD_NOTICE", title: "Context usage", text: lines.join("\n") });
    setInput("");
    return { handled: true };
  }

  const todoCommand = parseTodoCommand(trimmed);
  if (todoCommand) {
    if (todoCommand === "clear") {
      dispatch({ type: "CLEAR_TODO_ITEMS" });
    } else {
      dispatch({
        type: "SET_TODO_VIEW_MODE",
        mode: todoViewModeForCommand(todoCommand, state.todoViewMode),
      });
    }
    setInput("");
    return { handled: true };
  }

  if (/^\/paste-image$/i.test(trimmed)) {
    setInput("");
    await handlePasteImageRef();
    return { handled: true };
  }

  // /image <path> - add pending image
  const imageMatch = trimmed.match(/^\/image\s+(.+)$/i);
  if (imageMatch) {
    const imagePath = imageMatch[1]!.trim();
    if (imagePath.toLowerCase() === "clear") {
      pendingImagesRef.current = [];
      dispatch({ type: "CLEAR_PENDING_IMAGES" });
      setInput("");
      return { handled: true };
    }
    try {
      addPendingImageRef(await loadImageAttachment(imagePath, cwd));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      dispatch({ type: "ATTACHMENT_ERROR", message: `Unable to attach image: ${detail}` });
    }
    setInput("");
    return { handled: true };
  }
  const copyTarget = parseCopyCommand(trimmed);
  if (copyTarget) {
    setInput("");
    await copyResolvedText(copyTarget);
    return { handled: true };
  }

  const searchCommand = parseTranscriptSearchCommand(trimmed);
  if (searchCommand) {
    setInput("");
    // Plan against the transcript this command is about to publish: the notice
    // adds rows and may trigger the alternate layout's one-time prune, so an
    // offset derived from the pre-notice messages lands on the wrong rows.
    const plan = planTranscriptSearch({
      state,
      query: searchCommand.query,
      width: termWidth,
      availableHeight: feedHeight,
      // Flow layouts keep sealed history in the terminal's scrollback; the
      // offset math below only describes the dynamic frame.
      historyStartIndex: getSealedStaticCount(),
      thinkingMode: state.thinkingMode,
      expandedThinking: state.expandedThinking,
      streamingText: state.streamingText,
      streamingReasoning: state.streamingReasoning,
      busy: state.busy,
      ...(ctx.getMessageHeightCache ? { cache: ctx.getMessageHeightCache() } : {}),
    });
    dispatch({
      type: "ADD_NOTICE",
      title: TRANSCRIPT_SEARCH_NOTICE_TITLE,
      text: plan.noticeText,
    });
    // Only a single unambiguous match is scrolled to: with several hits the
    // user needs the notice list first, and jumping to an arbitrary one would
    // hide the others.
    if (plan.offset !== undefined) dispatch({ type: "SCROLL_TO", offset: plan.offset, intent: "explicit" });
    return { handled: true };
  }
  if (isBareTranscriptSearchCommand(trimmed)) {
    setInput("");
    dispatch({
      type: "ADD_NOTICE",
      title: TRANSCRIPT_SEARCH_NOTICE_TITLE,
      text: "Usage: /search <text>",
    });
    return { handled: true };
  }

  if (trimmed === "/help" || trimmed === "/?") {
    let templateDefs: readonly import("../slash-commands.ts").CommandDef[] = [];
    try {
      templateDefs = promptCommandDefs(await loadPromptCommandsForCwd(cwd));
    } catch {
      templateDefs = [];
    }
    dispatch({
      type: "ADD_NOTICE",
      title: "Available commands",
      text: [...SLASH_COMMANDS, ...templateDefs]
        .map((command) => `${command.usage.padEnd(28)} ${command.description}`)
        .join("\n"),
    });
    setInput("");
    return { handled: true };
  }

  // Claude-Code-style template commands: `.mini-agent/commands/<name>.md`
  // becomes `/name <args>` and expands to a plain agent prompt. Routed after
  // every built-in family so built-ins keep priority; the expansion returns
  // as a plan-turn override, so it runs a normal turn with the expanded text.
  if (trimmed.startsWith("/")) {
    const templateCommand = await expandKnownPromptCommand(
      await loadPromptCommandsForCwd(cwd).catch(() => []),
      commandInput,
      cwd,
      KNOWN_SLASH_COMMAND_NAMES,
    );
    if (templateCommand) {
      planCaptureRef.current = null;
      execCaptureRef.current = null;
      setInput("");
      const expandedCommand = templateCommand.prompt.trim();
      // A shortcut may expand into another built-in command (for example a
      // custom `/dev` template whose body is `/specdev $ARGUMENTS`). Re-enter
      // only the plan/model family: built-in slash routing must win over the
      // template's plain-prompt fallback, but recursion into this template
      // branch must stay bounded.
      if (/^\/specdev(?:\s|$)/i.test(expandedCommand)) {
        const nested = await handlePlanAndModelCommands(ctx, expandedCommand, trimmed);
        if (nested.handled) return nested.handled;
        return { handled: false, planTurnOverride: nested.planTurnOverride };
      }
      return {
        handled: false,
        planTurnOverride: {
          // Display what the user typed; the model still receives the
          // expanded template. Otherwise an inlined @file dumps the whole
          // document into the transcript.
          displayText: trimmed,
          prompt: templateCommand.prompt,
        },
      };
    }
  }

  const skillCommand = applySkillCommand(trimmed, skillNamesRef.current);
  if (skillCommand) {
    setSkillNames(skillCommand.activation.activeNames);
    dispatch({
      type: "ADD_NOTICE",
      title: "Skills",
      text: skillCommand.message,
    });
    setInput("");
    return { handled: true };
  }
  return undefined;
};

/** `/clear` helper no longer needed: the handler destructures
 *  `sessionManagerRef` directly, matching the original inline chain. */

/** Result of the plan/model family: it can consume the input, or leave a
 *  plan-turn override that the caller must carry into the final result. */
export type PlanModelOutcome = {
  handled?: CascadeResult;
  planTurnOverride: PlanOverrideResult | null | undefined;
};

/** Plan-turn overrides and profile/model/theme/effort configuration. */
export async function handlePlanAndModelCommands(
  ctx: CommandCascadeContext,
  trimmed: string,
  /** Text the user typed, when `trimmed` was expanded before parsing. */
  displayInput: string = trimmed,
): Promise<PlanModelOutcome> {
  const {
    dispatch,
    setInput,
    llm,
    llmRef,
    historyRef,
    localRoleLlmConfigsRef,
    planCaptureRef,
    execCaptureRef,
    resizeRefreshRef,
    acModeRef,
    modelPickerSectionRef,
    getPermissionManager,
    persistSessionSnapshot,
    runDirectToolRef,
    runSpecAgentTask,
    runSpecVerification,
    getSpecAbortSignal,
    specdevSelectionRef,
    openProfileListRef,
    openModelPicker,
    openEffortPicker,
    startAddCustomModel,
    handleEffortConfirm,
    setThemeDialogOpen,
    selectModelRef,
  } = ctx;

  // @file references in slash-command arguments are part of the user's
  // requirement, not terminal decoration. Expand them before built-in command
  // parsing so `/specdev implement @requirement.md` and custom shortcuts that
  // forward `@file` into `/specdev` keep the same inline file content.
  let commandInput = trimmed;
  if (/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(trimmed) && /@/.test(trimmed)) {
    commandInput = await expandCommandAtRefs(trimmed, ctx);
  }

  // /specdev — the unified requirement workflow. `<requirement>` clarifies the
  // requirement in plan mode and saves its criteria; a bare /specdev executes
  // the saved spec, choosing a fresh run or a gap continuation from the saved
  // state (never from the typed text). Routed before the plan-family parser so
  // a spec capture never starts an agent turn of its own.
  const requirementCommand = parseRequirementCommand(commandInput);
  if (requirementCommand?.kind === "spec") {
    planCaptureRef.current = { prompt: requirementCommand.task, kind: "spec" };
    execCaptureRef.current = null;
    setInput("");
    return {
      planTurnOverride: {
        // Keep the typed `/specdev ... @file` line in the transcript; the
        // expanded requirement only goes to the model.
        displayText: displayInput,
        prompt: requirementCommand.prompt,
        forceMode: "plan",
      },
    };
  }
  if (/^\/specdev-cancel$/i.test(trimmed)) {
    ctx.specdevSelectionRef.current = undefined;
    setInput("");
    return { handled: { handled: true }, planTurnOverride: null };
  }
  const specdevConfirmMatch = trimmed.match(/^\/specdev-confirm(?:\s+(direct|subagent|model))?$/i);
  const specdevConfirmed = specdevConfirmMatch !== null;
  if (requirementCommand?.kind === "execute" || specdevConfirmed) {
    if (ctx.foregroundCommandRunningRef.current) {
      setInput("");
      return {
        handled: { handled: true, ownsForegroundCommand: true },
        planTurnOverride: null,
      };
    }
    setInput("");
    let acquired = false;
    try {
      const current = await loadPlanDocument(ctx.cwd).catch(() => null);
      const selection = ctx.specdevSelectionRef.current;
      const mode = specdevConfirmMatch?.[1]?.toLowerCase();

      if (selection?.planId && current && (selection.planId !== current.id || selection.revision !== (current.revision ?? 0))) {
        ctx.specdevSelectionRef.current = undefined;
        dispatch({ type: "ADD_NOTICE", title: "Spec changed", text: "The saved spec changed while awaiting your choice. Review and approve it, then run /specdev again." });
        return { handled: { handled: true }, planTurnOverride: null };
      }

      if (mode === "direct" || mode === "subagent") {
        ctx.specdevSelectionRef.current = {
          useSubagents: mode === "subagent",
          modelConfirmed: mode === "direct",
          ...(current ? { planId: current.id, revision: current.revision ?? 0 } : {}),
        };
      } else if (mode === "model" && selection?.useSubagents) {
        selection.modelConfirmed = true;
      }

      const activeSelection = ctx.specdevSelectionRef.current;
      if (specdevConfirmed && !activeSelection && current) {
        ctx.specdevSelectionRef.current = { planId: current.id, revision: current.revision ?? 0 };
      }
      const selectionAfterModel = ctx.specdevSelectionRef.current;
      if (!specdevConfirmed || !selectionAfterModel || selectionAfterModel.useSubagents === undefined) {
        ctx.specdevSelectionRef.current = {
          ...(current ? { planId: current.id, revision: current.revision ?? 0 } : {}),
        };
        dispatch({
          type: "LOOP_EVENT",
          event: {
            type: "user_question",
            question: "How should /specdev run this approved spec?",
            options: ["Run directly with the current session model", "Use coder and reviewer subagents", "Cancel /specdev"],
            actions: ["/specdev-confirm direct\n/specdev-confirm", "/specdev-confirm subagent", "/specdev-cancel"],
            reason: "Choose whether this run should delegate to subagents.",
          },
        });
        return { handled: { handled: true }, planTurnOverride: null };
      }

      if (selectionAfterModel?.useSubagents && !selectionAfterModel.modelConfirmed) {
        let profileNames: string[] = [];
        try {
          const profiles = await loadProfileStore();
          profileNames = Object.keys(profiles.profiles).sort();
        } catch {
          profileNames = [];
        }
        const options = profileNames.map((name) => `Use saved model: ${name}`);
        options.push("Configure a new dedicated coder model (Base URL, API key, thinking level)");
        if (localRoleLlmConfigsRef.current.coder) options.push(`Continue with bound coder: ${localRoleLlmConfigsRef.current.coder.provider}/${localRoleLlmConfigsRef.current.coder.model}`);
        options.push("Cancel /specdev");
        const actions = profileNames.map((name) => `/model-role coder ${name}\n/specdev-confirm model`);
        actions.push("/specdev-model ");
        if (localRoleLlmConfigsRef.current.coder) actions.push("/specdev-confirm model");
        actions.push("/specdev-cancel");
        dispatch({
          type: "LOOP_EVENT",
          event: {
            type: "user_question",
            question: "Which coder model should the /specdev subagents use?",
            options,
            actions,
            reason: "Choose or configure the coder model before execution.",
          },
        });
        return { handled: { handled: true }, planTurnOverride: null };
      }

      if (!specdevConfirmed || mode === "direct" || mode === "subagent") {
        return { handled: { handled: true }, planTurnOverride: null };
      }
      if (ctx.foregroundCommandRunningRef.current) {
        return { handled: { handled: true, ownsForegroundCommand: true }, planTurnOverride: null };
      }
      ctx.foregroundCommandRunningRef.current = true;
      acquired = true;
      const execDeps = {
        cwd: ctx.cwd,
        dispatch,
        setInput,
        historyRef,
        localRoleLlmConfigsRef,
        getPermissionManager,
        runDirectToolRef,
        ...(runSpecAgentTask ? { runAgentTask: runSpecAgentTask } : {}),
        currentModel: llmRef.current,
        persistSessionSnapshot,
        ...(runSpecVerification
          ? { runHostVerification: (opts: { cwd: string; permissionMode: import("../../permissions.ts").PermissionMode; signal?: AbortSignal }) => runSpecVerification(opts) }
          : {}),
        ...(getSpecAbortSignal ? { abortSignal: getSpecAbortSignal() } : {}),
      };
      const runOptions = { useSubagents: selectionAfterModel?.useSubagents === true };
      if (current?.requirement?.phase === "gap-report") {
        await runSpecContinueCommand(execDeps, runOptions);
      } else {
        await runSpecCommand(execDeps, runOptions);
      }
    } finally {
      if (acquired) {
        ctx.foregroundCommandRunningRef.current = false;
        ctx.specdevSelectionRef.current = undefined;
      }
    }
    return { handled: { handled: true }, planTurnOverride: null };
  }

  const planTurnOverride = await parsePlanTurnOverride(commandInput, {
    cwd: ctx.cwd,
    dispatch,
    setInput,
    planCaptureRef,
    execCaptureRef,
    permissionManager: getPermissionManager(),
    displayInput,
  });
  if (planTurnOverride === null) {
    return { handled: { handled: true }, planTurnOverride };
  }

  // /profiles: show profile list
  if (/^\/profiles?$/i.test(trimmed)) {
    await openProfileListRef();
    return { handled: { handled: true }, planTurnOverride };
  }

  // /profiles delete <name>
  const profileDeleteMatch = trimmed.match(/^\/profiles?\s+delete\s+(.+)$/i);
  if (profileDeleteMatch) {
    const name = profileDeleteMatch[1]!.trim();
    try {
      await removeProfile(name);
      dispatch({ type: "LOOP_EVENT", event: { type: "tool_end", call: { id: "profiles-delete", name: "profiles delete", arguments: {} }, result: { content: `Profile "${name}" deleted.`, isError: false } } });
    } catch (err) {
      dispatch({ type: "LOOP_EVENT", event: { type: "tool_end", call: { id: "profiles-delete", name: "profiles delete", arguments: {} }, result: { content: err instanceof Error ? err.message : String(err), isError: true } } });
    }
    setInput("");
    dispatch({ type: "LOOP_EVENT", event: { type: "done", messages: historyRef.current } });
    return { handled: { handled: true }, planTurnOverride };
  }

  // /specdev-model <model> [url] [key] [--protocol ...]: configure the dedicated
  // coder model with the standard credential form, then resume `/specdev`.
  const specdevModelMatch = trimmed.match(/^\/specdev-model(?:\s+([\s\S]*))?$/i);
  if (specdevModelMatch) {
    const parsed = parseModelCommand(specdevModelMatch[1] ?? "");
    if (!parsed.reference) {
      setInput("/specdev-model ");
      dispatch({
        type: "ADD_NOTICE",
        title: "Spec coder model",
        text: "Usage: /specdev-model <provider/model> [base-url] [api-key] [--protocol openai|anthropic]",
      });
      return { handled: { handled: true }, planTurnOverride };
    }
    const match = findExactModelReferenceMatch(parsed.reference, getAllModels());
    if (match?.ambiguous) {
      setInput("/specdev-model ");
      dispatch({
        type: "ADD_NOTICE",
        title: "Spec coder model",
        text: `Model "${parsed.reference}" is ambiguous. Use a provider-qualified reference, for example provider/${parsed.reference}.`,
      });
      return { handled: { handled: true }, planTurnOverride };
    }
    setInput("");
    selectModelRef(parsed.reference, parsed.overrides, {
      forceSetup: true,
      onComplete: { kind: "specdev-coder" },
    });
    return { handled: { handled: true }, planTurnOverride };
  }

  // /model-role <role> <profile|clear>: per-conversation subagent override
  const modelRoleMatch = trimmed.match(/^\/model-role\s+([\w-]+)\s+(.+)$/i);
  if (modelRoleMatch) {
    const role = modelRoleMatch[1]!.toLowerCase();
    const profileName = modelRoleMatch[2]!.trim();
    try {
      if (profileName.toLowerCase() === "clear") {
        delete localRoleLlmConfigsRef.current[role];
      } else {
        const store = await loadProfileStore();
        const profile = store.profiles[profileName];
        if (!profile) throw new Error(`Profile not found: ${profileName}`);
        const roleLlm = switchLlmModel(llmRef.current, profile.model, {
          baseUrl: profile.baseUrl,
          apiKey: profile.apiKey,
        });
        localRoleLlmConfigsRef.current = { ...localRoleLlmConfigsRef.current, [role]: roleLlm };
      }
      await persistSessionSnapshot(historyRef.current);
      dispatch({
        type: "ADD_NOTICE",
        title: "Subagent model",
        text: profileName.toLowerCase() === "clear"
          ? `Cleared the ${role} model override for this conversation.`
          : `Set the ${role} model override for this conversation.`,
      });
    } catch (error) {
      dispatch({ type: "ADD_NOTICE", title: "Subagent model", text: error instanceof Error ? error.message : String(error) });
    }
    setInput("");
    return { handled: { handled: true }, planTurnOverride };
  }

  // /theme [name]: list or switch terminal color themes (gemini-cli style).
  const themeCommandMatch = trimmed.match(/^\/theme(?:\s+(\S+))?$/i);
  if (themeCommandMatch) {
    const themeArg = themeCommandMatch[1]?.toLowerCase();
    if (!themeArg) {
      setThemeDialogOpen(true);
    } else if (applyTheme(themeArg)) {
      persistThemeName(themeArg);
      // Re-print the recent stream window so visible history picks up the
      // new palette; older frozen lines keep their old colors. NaN defeats
      // the width-equality guard in the resize-refresh effect exactly once.
      resizeRefreshRef.current = Number.NaN;
      dispatch({ type: "ADD_NOTICE", title: "Theme", text: `Theme set to "${activeThemeName()}". Selection saved for next start.` });
    } else {
      dispatch({ type: "ADD_NOTICE", title: "Theme", text: `Unknown theme "${themeArg}".\n\n${formatThemeListText()}` });
    }
    setInput("");
    return { handled: { handled: true }, planTurnOverride };
  }

  if (/^\/model(?:\s+.*)?$/i.test(trimmed)) {
    const parsed = parseModelCommand(trimmed.replace(/^\/model\s*/i, ""));
    if (!parsed.reference) {
      setInput("");
      openModelPicker();
    } else {
      if (isAddCustomModelRow(parsed.reference)) {
        setInput("");
        startAddCustomModel();
        return { handled: { handled: true }, planTurnOverride };
      }
      const match = findExactModelReferenceMatch(parsed.reference, getAllModels());
      if (match?.ambiguous) openModelPicker(parsed.reference);
      else {
        // Any `/model ref` reaching the submit handler is a catalog-side
        // selection and forces the credential form. The "Configured models"
        // side never gets here: its Enter path short-circuits earlier in
        // onSubmit via activateConfiguredProfileRef, and Tab completion is
        // blocked there (resolveAutocompleteNav returns "ignore"). Tab
        // completion on the catalog side clears acMode BEFORE the user hits
        // Enter, so acMode alone can't distinguish "Tab-completed from the
        // catalog" from "typed at the idle prompt" - both must re-enter the
        // API key. Only an explicit configured-section picker submission
        // (live model-picker on the configured side) keeps saved-profile
        // reuse. acMode/section are not in this callback's dependency
        // array, so read the live values from refs.
        const liveAcMode = acModeRef.current;
        const livePickerSection = modelPickerSectionRef.current;
        selectModelRef(
          parsed.reference,
          parsed.overrides,
          modelSubmitNeedsSetup(liveAcMode, livePickerSection) ? { forceSetup: true } : undefined,
        );
      }
    }
    return { handled: { handled: true }, planTurnOverride };
  }

  // /effort: Antigravity-style Effort slider over the levels the active
  // model actually supports; an explicit level argument applies directly.
  if (/^\/effort(?:\s+(?:off|minimal|low|med|medium|high|xhigh|max|ultra))?$/i.test(trimmed)) {
    setInput("");
    const arg = trimmed.replace(/^\/effort\s*/i, "").trim().toLowerCase();
    if (arg) {
      const normalized = arg === "med" ? "medium" : arg;
      const levels = getThinkingLevelChoices(llmRef.current);
      const requested = (levels as string[]).includes(normalized) ? normalized as ModelThinkingLevel : undefined;
      if (requested) {
        handleEffortConfirm(requested);
      } else {
        dispatch({
          type: "ADD_NOTICE",
          title: "Effort",
          text: `Level "${arg}" is not supported by ${llm.provider}/${llm.model}. Supported: ${levels.join(", ")}`,
        });
      }
      return { handled: { handled: true }, planTurnOverride };
    }
    openEffortPicker();
    return { handled: { handled: true }, planTurnOverride };
  }

  return { planTurnOverride };
}

/** Workspace commands: /diff, /init, direct tool slash commands, and the
 *  unknown-command guard. Runs last so specific families win first. The
 *  plan-turn override flows through so `/plan ...` prompts are not rejected
 *  as unknown commands. */
export const handleWorkspaceCommands = async (
  ctx: CommandCascadeContext,
  trimmed: string,
  planTurnOverride?: PlanOverrideResult | null,
): Promise<CascadeResult | undefined> => {
  const {
    cwd,
    dispatch,
    setInput,
    llm,
    historyRef,
    diffFilesRef,
    setDiffFileCandidates,
    setAcIndex,
    setAcMode,
    runTodosCommand,
    runDirectToolRef,
  } = ctx;

  // /diff opens a picker over the workspace's changed files; Enter shows
  // the selected file's Git diff as a local notice (no model turn).
  if (/^\/diff$/i.test(trimmed)) {
    setInput("");
    try {
      const files = await new GitWorkflow(cwd).changedFiles();
      if (files.length === 0) {
        dispatch({ type: "ADD_NOTICE", title: "Git diff", text: "No changed files in this workspace." });
        return { handled: true };
      }
      diffFilesRef.current = files.map((file) => file.path);
      setDiffFileCandidates(diffFilesRef.current);
      setAcIndex(0);
      setAcMode("workspace-diff-files");
    } catch (error) {
      dispatch({ type: "ADD_NOTICE", title: "Git diff", text: error instanceof Error ? error.message : String(error) });
    }
    return { handled: true };
  }

  // /init uses the bounded LLM project snapshot from initAgentMd. --print
  // previews the deterministic template without calling the model or writing.
  const initCommand = parseInitCommand(trimmed);
  if (initCommand) {
    setInput("");
    if (initCommand.kind === "error") {
      dispatch({ type: "ADD_NOTICE", title: "Init", text: initCommand.message });
      return { handled: true };
    }
    try {
      const result = await initAgentMd({
        cwd,
        force: initCommand.force,
        print: initCommand.print,
        llm: !initCommand.print,
        llmConfig: llm,
      });
      if (initCommand.print) {
        dispatch({ type: "ADD_NOTICE", title: "AGENT.MD Template Preview", text: result.content });
        return { handled: true };
      }
      dispatch({
        type: "ADD_NOTICE",
        title: "AGENT.MD",
        text: `${result.overwritten ? "Overwrote" : "Created"} AGENT.MD. Instructions are now active for subsequent turns.${result.llmFallback ? " Model generation failed; used the template instead." : ""}`,
      });
    } catch (error) {
      dispatch({
        type: "ADD_NOTICE",
        title: "Init Failed",
        text: error instanceof Error ? error.message : String(error),
      });
    }
    return { handled: true };
  }

  // Slash commands → direct tool
  const slashCmd = parseSlashCommand(trimmed);
  if (slashCmd) {
    if (slashCmd.cmd === "todos-run") {
      void runTodosCommand(trimmed, slashCmd);
      return { handled: true };
    }
    setInput("");
    dispatch({ type: "USER_MESSAGE", text: trimmed });
    switch (slashCmd.cmd) {
      case "read": await runDirectToolRef("read", { path: slashCmd.path }); break;
      case "bash": await runDirectToolRef("bash", { command: slashCmd.command }); break;
      case "ls":   await runDirectToolRef("ls",   { path: slashCmd.path }); break;
      case "find": await runDirectToolRef("find", { pattern: slashCmd.pattern, path: slashCmd.path }); break;
      case "grep": await runDirectToolRef("grep", { pattern: slashCmd.pattern, path: slashCmd.path }); break;
    }
    dispatch({ type: "LOOP_EVENT", event: { type: "done", messages: historyRef.current } });
    return { handled: true };
  }

  // A leading "/" that is not a known command is a typo or free text. Claude-
  // Code-style: do not block the submission — note it and let it reach the
  // model as an ordinary prompt, so a `/deploy the app` style message still works.
  const unknownCommand = parseUnknownSlashCommand(trimmed);
  if (unknownCommand && !planTurnOverride) {
    dispatch({
      type: "ADD_NOTICE",
      title: "Unknown command",
      text: `${unknownCommand} is not a command; sending it as a message. Use /help to list the available commands.`,
    });
  }

  return undefined;
};
