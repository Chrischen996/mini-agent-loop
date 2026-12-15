// tui-core — renderer-agnostic TurnRunner for headless consumers.
//
// Composes policy pauses, timeout, permission, and persistence around the
// shared runAgentTurn core. The store owns presentation state while this
// runner owns AgentMessage history; LOOP_EVENT dispatch connects the two.
// The shipped Ink TUI invokes the same core directly for its UI-specific
// lifecycle; this runner remains available for headless integration.

import type { LlmConfig, ChatFn } from "../../llm/index.ts";
import {
  createAgentHistory,
  toolProviderAdvertisesModeRequest,
  toolProviderHasTools,
  type AgentRuntimeRef,
  type LoopEvent,
} from "../../loop.ts";
import { applyPermissionModePrompt } from "../../loop/prompt.ts";
import { runTuiAgentTurn, tuiContinuationPrompt, type TuiTurnStop } from "../agent-turn.ts";
import { buildTuiSystemPrompt, type TuiSystemPromptContext } from "../system-prompt.ts";
import { LlmTimeoutError } from "../../llm/retry.ts";
import {
  PermissionModeChangedError,
  type PermissionManager,
  type PermissionTurnContext,
} from "../../permissions.ts";
import type { AgentMessage, MessageContent } from "../../types.ts";
import type { ToolProvider } from "../../tools/types.ts";
import type { RuntimeExecutionContext } from "../../runtime/policy-types.ts";
import type { AutoSubagentOptions } from "../../subagent/auto.ts";
import type { MessagePreprocessor } from "../../preprocessors/index.ts";
import type { SkillRegistry } from "../../skills/types.ts";
import { TurnEventBuffer } from "../stream-buffer.ts";
import { resolveAtRefs } from "../at-refs-resolver.ts";
import { imageAttachmentToPart } from "../image-attachments.ts";
import { formatLlmTimeoutMessage } from "../turn-messages.ts";
import type { ImageAttachment, TuiAction, TuiStore } from "../state.ts";

export type TerminalSubmitOptions = {
  userContent?: MessageContent;
  displayText?: string;
  images?: ImageAttachment[];
};

export type TerminalTurnResult = {
  succeeded: boolean;
  history: AgentMessage[];
  errorMessage?: string;
  stop?: TuiTurnStop;
};

export type TurnRunnerOptions = {
  store: TuiStore;
  llm: LlmConfig;
  tools: ToolProvider;
  permissionManager: PermissionManager;
  /**
   * Resolve the permission session on every call so `/resume` and `/clear`
   * keep permission requests scoped to the active session id.
   */
  getPermissionSessionId?: () => string;
  permissionSessionId?: string;
  /** Seed the runner with a restored AgentMessage[] history. */
  history?: AgentMessage[];
  autoSubagent?: AutoSubagentOptions;
  preprocessors?: MessagePreprocessor[];
  runtimeRef?: AgentRuntimeRef;
  runtimeContext?: RuntimeExecutionContext;
  globalTokenBudget?: number;
  cwd?: string;
  thinkingMode?: "fixed" | "adaptive";
  autoValidate?: boolean;
  autoCheckpoint?: boolean;
  skillNames?: string[];
  skillRegistry?: SkillRegistry;
  sessionId?: string;
  chat?: ChatFn;
  /**
   * Boot-time prompt context (agentsMd, memory, workspace snapshot). When
   * supplied, fresh histories are built from the full TUI system prompt
   * (same baseline as the Ink client) instead of the bare default.
   */
  systemPromptContext?: TuiSystemPromptContext;
  runPolicy?: import("../../loop.ts").AgentRunPolicy;
  /** Explicit legacy hard stop; reaching it pauses until the user continues. */
  maxTurns?: number;
  onCheckpoint?: import("../../loop.ts").AgentTurnOptions["onCheckpoint"];
  /** @deprecated Runs now pause at limits; kept for source compatibility. */
  maxContinues?: number;

  onLlmChange?: (llm: LlmConfig) => void;
  onPermissionTurnChange?: (turn: PermissionTurnContext | undefined) => void;
  /** Persist the user message before the first model request. */
  onTurnStarted?: (result: { prompt: string; history: AgentMessage[] }) => void | Promise<void>;
  onTurnFinished?: (result: TerminalTurnResult) => void | Promise<void>;
};

/**
 * Owns the single mutable AgentMessage history for a TUI session. UI code
 * only dispatches actions; it never reimplements the agent loop or appends
 * model/tool messages itself.
 *
 * API-compatible with the `createAgentSession` entry in `index.ts`.
 */
export class TurnRunner {
  private history: AgentMessage[];
  private activeLlm: LlmConfig;
  private activeThinkingMode: "fixed" | "adaptive";
  private activeSessionId: string | undefined;
  private activeTurn: Promise<TerminalTurnResult> | undefined;
  private readonly queuedSubmissions: Array<{
    prompt: string;
    options: TerminalSubmitOptions;
    resolve: (result: TerminalTurnResult) => void;
  }> = [];
  private readonly options: TurnRunnerOptions;
  private readonly streamBuffer: TurnEventBuffer;
  private abortController?: AbortController;

  constructor(options: TurnRunnerOptions) {
    this.options = options;
    this.activeLlm = options.llm;
    this.activeThinkingMode = options.thinkingMode ?? "fixed";
    this.activeSessionId = options.sessionId;
    this.history = options.history ?? this.createFreshHistory();
    this.streamBuffer = new TurnEventBuffer((event) => this.dispatch({ type: "LOOP_EVENT", event }));
  }

  /**
   * Fresh history from the full TUI prompt when a boot context is supplied
   * (workspace snapshot + agentsMd + memory), falling back to the bare
   * default prompt for consumers that do not provide one.
   */
  private createFreshHistory(mode = this.options.permissionManager.getMode()): AgentMessage[] {
    const context = this.options.systemPromptContext;
    if (!context || (context.agentsMd === undefined && context.memorySection === undefined && context.workspaceSnapshot === undefined)) {
      return createAgentHistory(
        undefined,
        mode,
        {
          modeRequest: toolProviderAdvertisesModeRequest(this.options.tools),
          askUser: toolProviderHasTools(this.options.tools, ["ask_user"]),
        },
      );
    }
    return createAgentHistory(buildTuiSystemPrompt(mode, context), mode);
  }

  getHistory(): AgentMessage[] {
    return this.history;
  }

  getLlm(): LlmConfig {
    return this.activeLlm;
  }

  setLlm(llm: LlmConfig): void {
    this.activeLlm = llm;
    this.options.onLlmChange?.(llm);
  }

  getThinkingMode(): "fixed" | "adaptive" {
    return this.activeThinkingMode;
  }

  setThinkingMode(mode: "fixed" | "adaptive"): void {
    this.activeThinkingMode = mode;
  }

  getSkillNames(): string[] {
    return [...(this.options.skillNames ?? [])];
  }

  setSkillNames(names: string[]): void {
    if (!this.options.skillNames) this.options.skillNames = [];
    this.options.skillNames.splice(0, this.options.skillNames.length, ...names);
  }

  resetHistory(mode = this.options.permissionManager.getMode()): void {
    this.history = this.createFreshHistory(mode);
  }

  replaceHistory(history: AgentMessage[]): void {
    this.history = history;
  }

  /**
   * Record a direct slash-tool invocation in the same history used by agent
   * turns. Direct tools do not ask the model for an assistant message, but a
   * synthetic tool call/result pair keeps `/resume` faithful to what the
   * user actually ran and lets the normal persistence hook save it.
   */
  async recordDirectToolTurn(
    prompt: string,
    call: import("../../types.ts").ToolCall,
    result: import("../../tools/types.ts").ToolResult,
  ): Promise<TerminalTurnResult> {
    this.history = [
      ...this.history,
      { role: "user", content: prompt },
      { role: "assistant", content: "", toolCalls: [call] },
      {
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: result.content,
        ...(result.isError ? { isError: true } : {}),
      },
    ];
    const outcome: TerminalTurnResult = {
      succeeded: !result.isError,
      history: this.history,
      ...(result.isError ? { errorMessage: String(result.content) } : {}),
    };
    try {
      await this.options.onTurnFinished?.(outcome);
    } catch {
      // Persistence/finalization must not turn a completed direct tool into a
      // failed chat action.
    }
    return outcome;
  }

  setSessionId(sessionId: string): void {
    this.activeSessionId = sessionId;
  }

  isBusy(): boolean {
    return this.activeTurn !== undefined;
  }

  /**
   * Wait until the active turn has run its finalization hooks. This lets a
   * terminal shutdown preserve the last history snapshot after cancellation.
   */
  async waitForIdle(): Promise<void> {
    const activeTurn = this.activeTurn;
    if (!activeTurn) return;
    await activeTurn.catch(() => undefined);
  }

  getQueuedCount(): number {
    return this.queuedSubmissions.length;
  }

  /** Submit one user turn; concurrent prompts are drained FIFO after the active turn. */
  submit(prompt: string, submitOptions: TerminalSubmitOptions = {}): Promise<TerminalTurnResult> {
    if (this.activeTurn) {
      return new Promise((resolve) => {
        this.queuedSubmissions.push({ prompt, options: submitOptions, resolve });
      });
    }
    const run = this.run(prompt, submitOptions);
    let tracked: Promise<TerminalTurnResult>;
    tracked = run.finally(() => {
      if (this.activeTurn !== tracked) return;
      this.activeTurn = undefined;
      const next = this.queuedSubmissions.shift();
      if (!next) return;
      this.submit(next.prompt, next.options).then(next.resolve, (error) => {
        next.resolve({
          succeeded: false,
          history: this.history,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });
    });
    this.activeTurn = tracked;
    return tracked;
  }

  abort(): void {
    this.abortController?.abort();
    const queued = this.queuedSubmissions.splice(0);
    for (const item of queued) {
      item.resolve({ succeeded: false, history: this.history, errorMessage: "turn aborted" });
    }
  }

  resolvePermission(decision: "allow" | "deny"): boolean {
    const pending = this.options.store.getState().pendingPermission;
    if (!pending) return false;
    const resolved = this.options.permissionManager.resolve(
      pending.sessionId,
      pending.requestId,
      decision,
    );
    if (resolved) this.dispatch({ type: "CLEAR_PENDING_PERMISSION" });
    return resolved;
  }

  /**
   * Answer a model-initiated permission-mode request.
   *
   * Headless parity with the Ink client's `A`/`D` handling: the model only
   * asks, so the mode changes here and nowhere else. Returns whether the mode
   * actually changed (`false` for a dismiss, a missing card, or a no-op).
   *
   * A mid-turn switch aborts the running turn with `PermissionModeChangedError`
   * by design; callers that want the task resumed should submit the
   * continuation prompt afterwards (see `modeRequestContinuationPrompt`).
   */
  resolveModeRequest(decision: "switch" | "dismiss"): boolean {
    const pending = this.options.store.getState().pendingModeRequest;
    if (!pending) return false;
    if (decision === "dismiss") {
      this.dispatch({ type: "CLEAR_MODE_REQUEST" });
      return false;
    }
    const manager = this.options.permissionManager;
    const changed = manager.getMode() !== pending.mode;
    if (changed) {
      manager.setMode(pending.mode, "model_request", pending.reason);
      applyPermissionModePrompt(this.history, pending.mode);
    }
    this.dispatch({ type: "SET_PERMISSION_MODE", mode: pending.mode });
    this.dispatch({ type: "CLEAR_MODE_REQUEST" });
    return changed;
  }

  private dispatch(action: TuiAction): void {
    this.options.store.dispatch(action);
  }

  /** Capabilities the headless history's system prompt must reflect. */
  private systemPromptCapabilities(): { modeRequest: boolean; askUser: boolean } {
    return {
      modeRequest: toolProviderAdvertisesModeRequest(this.options.tools),
      askUser: toolProviderHasTools(this.options.tools, ["ask_user"]),
    };
  }

  private async run(prompt: string, submitOptions: TerminalSubmitOptions): Promise<TerminalTurnResult> {
    const text = prompt.trim();
    if (!text) return { succeeded: false, history: this.history };
    const state = this.options.store.getState();
    if (state.busy) return { succeeded: false, history: this.history };
    const isContinuation = /^\/continue$/i.test(text);
    let currentPrompt = prompt;
    if (/^\/continue(?:\s|$)/i.test(text)) {
      try {
        if (!isContinuation) throw new Error("Usage: /continue");
        if (submitOptions.images?.length || submitOptions.userContent !== undefined) {
          throw new Error("Submit attachments with a new prompt before continuing.");
        }
        currentPrompt = tuiContinuationPrompt(this.history);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.dispatch({ type: "ADD_NOTICE", title: "Continue", text: errorMessage });
        return { succeeded: false, history: this.history, errorMessage };
      }
    }

    if (isContinuation) this.dispatch({ type: "CONTINUE_TURN" });
    else this.dispatch({
      type: "USER_MESSAGE",
      text: prompt,
      ...(submitOptions.displayText !== undefined ? { displayText: submitOptions.displayText } : {}),
      ...(submitOptions.images?.length ? { images: submitOptions.images } : {}),
    });

    const abortController = new AbortController();
    this.abortController = abortController;
    const permissionTurn = this.options.permissionManager.beginTurn(
      this.options.getPermissionSessionId?.() ?? this.options.permissionSessionId ?? this.activeSessionId ?? "tui-session",
      (request) => this.dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
      abortController.signal,
    );
    this.options.onPermissionTurnChange?.(permissionTurn);
    const runId = this.streamBuffer.start();
    let turnLlm = this.activeLlm;
    let userContent = submitOptions.userContent;
    let stop: TuiTurnStop | undefined;
    let succeeded = false;
    let errorMessage: string | undefined;
    let aborted = false;

    try {
      await this.options.onTurnStarted?.({
        prompt,
        history: isContinuation ? this.history : [
          ...this.history,
          { role: "user", content: submitOptions.userContent ?? prompt },
        ],
      });
      if (userContent === undefined && !isContinuation) {
        userContent = await resolveAtRefs(text, permissionTurn, this.options.tools, undefined, this.options.runtimeContext, this.options.cwd);
      }
      if (submitOptions.images?.length) {
        const imageParts = await Promise.all(
          submitOptions.images.map((image) => imageAttachmentToPart(image)),
        );
        const textParts =
          typeof userContent === "string"
            ? [{ type: "text" as const, text: userContent }]
            : userContent ?? [];
        userContent = [...textParts, ...imageParts];
      }

        try {
          const result = await runTuiAgentTurn(this.history, currentPrompt, {
            llm: { ...turnLlm, ...(this.activeSessionId ? { sessionId: this.activeSessionId } : {}) },
            tools: this.options.tools,
            chat: this.options.chat,
            autoSubagent: this.options.autoSubagent,
            preprocessors: this.options.preprocessors,
            userContent,
            isContinuation,
            runPolicy: this.options.runPolicy,
            maxTurns: this.options.maxTurns,
            permissionTurn,
            runtimeRef: this.options.runtimeRef,
            runtimeContext: this.options.runtimeContext,
            globalTokenBudget: this.options.globalTokenBudget,
            thinkingMode: this.activeThinkingMode,
            autoValidate: this.options.autoValidate ?? false,
            validationWorkspace: this.options.cwd,
            autoCheckpoint: this.options.autoCheckpoint ?? false,
            skillNames: this.options.skillNames,
            skillRegistry: this.options.skillRegistry,
            onCheckpoint: async (checkpoint) => {
              this.history = checkpoint.messages;
              await this.options.onCheckpoint?.(checkpoint);
            },
            onEvent: (event) => {
              if (event.type === "aborted") aborted = true;
              if (event.type === "thinking_policy") {
                // Adaptive escalation is local to this turn; the session-owned
                // level is unchanged for persistence and shortcuts.
                turnLlm = { ...turnLlm, thinkingLevel: event.level };
              }
              this.streamBuffer.handle(runId, event);
            },
          });
          this.history = result.history;
          stop = result.stop;
          succeeded = !stop && !aborted;
        } catch (error) {
          if (error instanceof LlmTimeoutError && error.messages) {
            this.history = error.messages;
            errorMessage = formatLlmTimeoutMessage(error);
            this.streamBuffer.handle(runId, { type: "error", message: errorMessage });
          } else if (error instanceof PermissionModeChangedError || abortController.signal.aborted) {
            aborted = true;
            this.streamBuffer.handle(runId, this.abortEvent(this.history, abortController.signal.reason));
          } else {
            errorMessage = error instanceof Error ? error.message : String(error);
            this.streamBuffer.handle(runId, { type: "error", message: errorMessage });
          }
        }
    } finally {
      this.streamBuffer.finish(runId);
      permissionTurn.close();
      this.options.onPermissionTurnChange?.(undefined);
      this.abortController?.abort();
      this.abortController = undefined;
      const result: TerminalTurnResult = {
        succeeded,
        history: this.history,
        ...(errorMessage ? { errorMessage } : {}),
        ...(stop ? { stop } : {}),
      };
      try {
        await this.options.onTurnFinished?.(result);
      } catch {
        // Finalization hooks are bookkeeping and must not break the turn.
      }
      return result;
    }
  }

  private abortEvent(
    history: AgentMessage[],
    reason: unknown,
  ): Extract<LoopEvent, { type: "aborted" }> {
    if (reason instanceof PermissionModeChangedError) {
      return {
        type: "aborted",
        messages: history,
        reason: "permission_mode_changed",
        previousMode: reason.previousMode,
        permissionMode: reason.mode,
      };
    }
    return { type: "aborted", messages: history };
  }
}
