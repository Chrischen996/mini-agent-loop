// Plan, profile, model, theme, and effort command handling.
//
// Kept separate from the other slash-command families so each module owns one
// coherent part of the command cascade.

import { findExactModelReferenceMatch, getAllModels } from "../../models.ts";
import { buildLlmConfigFromProfile, switchLlmModel } from "../../llm/index.ts";
import { getThinkingLevelChoices } from "../../think-intensity.ts";
import { isAddCustomModelRow } from "../model-picker.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import { getEffectiveProfile, loadProfileStore, removeProfile } from "../../profile-store.ts";
import type { CommandCascadeContext, CascadeResult } from "./command-cascade.ts";
import type { PlanOverrideResult } from "../plan-commands.ts";
import { parseModelCommand, modelSubmitNeedsSetup } from "../model-command.ts";
import { parsePlanTurnOverride } from "../plan-commands.ts";
import { loadPlanDocument } from "../../plan/index.ts";
import { parseRequirementCommand, runSpecCommand } from "../requirement-commands.ts";
import { runSpecContinueCommand } from "../requirement-continue.ts";
import { applyTheme, persistThemeName, formatThemeListText, activeThemeName } from "../theme.ts";
import { expandAtRefsText } from "../../at-refs.ts";

/** Keep profile I/O and its completion tied to the originating conversation. */
export async function handleRoleModelCommand(
  ctx: Pick<CommandCascadeContext, "getSessionManager" | "setInput" | "llmRef" | "localRoleLlmConfigsRef" | "historyRef" | "persistSessionSnapshot" | "dispatch">,
  role: string,
  profileName: string,
  loadStore = loadProfileStore,
): Promise<void> {
  const manager = ctx.getSessionManager();
  const sessionId = manager.sessionId;
  const isCurrentSession = () => manager.sessionId === sessionId;
  const clearing = profileName.toLowerCase() === "clear";
  ctx.setInput("");
  try {
    if (clearing) {
      delete ctx.localRoleLlmConfigsRef.current[role];
    } else {
      const store = await loadStore();
      // /clear and resume update the manager synchronously, before React renders.
      if (!isCurrentSession()) return;
      const profile = getEffectiveProfile(store, profileName);
      if (!profile) throw new Error(`Profile not found: ${profileName}`);
      const roleLlm = buildLlmConfigFromProfile(ctx.llmRef.current, profile);
      ctx.localRoleLlmConfigsRef.current = { ...ctx.localRoleLlmConfigsRef.current, [role]: roleLlm };
    }
    await ctx.persistSessionSnapshot(ctx.historyRef.current);
    if (!isCurrentSession()) return;
    ctx.dispatch({
      type: "ADD_NOTICE",
      title: "Subagent model",
      text: clearing
        ? `Cleared the ${role} model override for this conversation.`
        : `Set the ${role} model override for this conversation.`,
    });
  } catch (error) {
    if (!isCurrentSession()) return;
    ctx.dispatch({ type: "ADD_NOTICE", title: "Subagent model", text: error instanceof Error ? error.message : String(error) });
  }
}

async function expandCommandAtRefs(text: string, ctx: CommandCascadeContext): Promise<string> {
  return expandAtRefsText(text, ctx.cwd);
}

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
  const commandSessionId = ctx.getConversationId();
  const isCurrentSession = () => ctx.getConversationId() === commandSessionId;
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
  if (!isCurrentSession()) return { handled: { handled: true }, planTurnOverride: null };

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
      if (!isCurrentSession() || ctx.foregroundCommandRunningRef.current) {
        return { handled: { handled: true }, planTurnOverride: null };
      }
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
          if (!isCurrentSession() || ctx.foregroundCommandRunningRef.current) {
            return { handled: { handled: true }, planTurnOverride: null };
          }
          profileNames = Object.keys(profiles.profiles).sort();
        } catch {
          if (!isCurrentSession() || ctx.foregroundCommandRunningRef.current) {
            return { handled: { handled: true }, planTurnOverride: null };
          }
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
        isCurrentSession,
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
  // coder model with the standard credential form. Execution-stage setup
  // resumes `/specdev`; setup opened from a clarification card returns to that
  // still-pending question without submitting an execution command.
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
      onComplete: {
        kind: ctx.state.pendingQuestion?.workflow === "specdev-clarification"
          ? "specdev-coder-clarification"
          : "specdev-coder",
      },
    });
    return { handled: { handled: true }, planTurnOverride };
  }

  // /model-role <role> <profile|clear>: per-conversation subagent override
  const modelRoleMatch = trimmed.match(/^\/model-role\s+([\w-]+)\s+(.+)$/i);
  if (modelRoleMatch) {
    const role = modelRoleMatch[1]!.toLowerCase();
    const profileName = modelRoleMatch[2]!.trim();
    await handleRoleModelCommand(ctx, role, profileName);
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
