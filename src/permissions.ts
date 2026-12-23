import { randomUUID } from "node:crypto";
import type { Tool, ToolResult, ToolSource, ToolExecutionOptions } from "./tools/types.ts";
import { resolveToolCapabilities } from "./runtime/tool-types.ts";

export type PermissionDecision = "allow" | "deny";
export type PermissionRisk = "safe" | "medium" | "high";
export type PermissionRequest = {
  id: string;
  sessionId: string;
  tool: string;
  arguments: Record<string, unknown>;
  risk: PermissionRisk;
  source?: ToolSource;
};

export type PermissionMode = "plan" | "ask" | "bypass";
export type HeadlessPermissionMode = Exclude<PermissionMode, "ask">;

export const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "ask", "bypass"] as const;

/** Explain the safe migration path for the removed interactive approval mode. */
export function removedApprovalModeMessage(subject = "Permission mode 'approval'"): string {
  return `${subject} was removed; use 'plan' for read-only analysis or 'bypass' for trusted execution. For human review before writes, use the plan workflow.`;
}

/** The per-tool confirmation mode is intentionally available only to the TUI. */
export function askPermissionModeMessage(subject = "Permission mode 'ask'"): string {
  return `${subject} is available only in the interactive TUI; use 'plan' or 'bypass' for CLI and HTTP runs.`;
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

export function isHeadlessPermissionMode(value: unknown): value is HeadlessPermissionMode {
  return value === "plan" || value === "bypass";
}

export function resolveHeadlessPermissionMode(
  value: unknown,
  fallback: HeadlessPermissionMode = "plan",
): HeadlessPermissionMode {
  // A saved interactive session must never inherit unattended write access.
  if (value === "ask" || value === "approval") return "plan";
  return isHeadlessPermissionMode(value) ? value : fallback;
}

export function resolveServerPermissionMode(option: unknown, envValue: unknown): HeadlessPermissionMode {
  if (option !== undefined) {
    if (isHeadlessPermissionMode(option)) return option;
    if (option === "ask") throw new Error(askPermissionModeMessage());
    if (option === "approval") throw new Error(removedApprovalModeMessage());
    throw new Error("AgentServerOptions.permissionMode must be plan or bypass");
  }
  if (envValue === "approval") {
    throw new Error(removedApprovalModeMessage("MINI_AGENT_PERMISSION_MODE=approval"));
  }
  if (envValue === "ask") {
    throw new Error(askPermissionModeMessage("MINI_AGENT_PERMISSION_MODE=ask"));
  }
  return resolveHeadlessPermissionMode(envValue);
}

export class PermissionModeChangedError extends Error {
  readonly previousMode: PermissionMode;
  readonly mode: PermissionMode;
  readonly previousRevision: number;
  readonly revision: number;

  constructor(previousMode: PermissionMode, mode: PermissionMode, previousRevision: number, revision: number) {
    super(`Permission mode changed from ${previousMode} to ${mode}`);
    this.name = "AbortError";
    this.previousMode = previousMode;
    this.mode = mode;
    this.previousRevision = previousRevision;
    this.revision = revision;
  }
}

export type PermissionModeChange = {
  changed: boolean;
  previousMode: PermissionMode;
  mode: PermissionMode;
  previousRevision: number;
  revision: number;
  interrupted: boolean;
};

/**
 * Who asked for a permission-mode change.
 *
 * Audit needs to distinguish "the human pressed Shift+Tab" from "the model
 * asked and the human confirmed", because only the second one means the
 * transcript influenced the policy.
 */
export type PermissionModeChangeSource = "user" | "model_request" | "workflow" | "restore";

export type PermissionTurnContext = {
  readonly mode: PermissionMode;
  readonly revision: number;
  readonly signal: AbortSignal;
  authorize(tool: Tool, args: Record<string, unknown>, signal?: AbortSignal): Promise<void>;
  execute(tool: Tool, args: Record<string, unknown>, signal?: AbortSignal, beforeExecute?: () => void | Promise<void>, options?: ToolExecutionOptions): Promise<ToolResult>;
  assertCurrent(): void;
  close(): void;
};

type Pending = {
  request: PermissionRequest;
  revision: number;
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
};

type ActiveTurn = {
  sessionId: string;
  revision: number;
  controller: AbortController;
};

export type PermissionManagerOptions = {
  /** Set false for non-interactive entry points so an accidental ask mode fails closed. */
  allowAsk?: boolean;
};

function mergeAbortSignals(...signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const active = [...new Set(
    signals.filter((signal): signal is AbortSignal => Boolean(signal)),
  )];
  if (active.length === 0) return { signal: new AbortController().signal, cleanup: () => {} };
  if (active.length === 1) return { signal: active[0]!, cleanup: () => {} };

  // Native composition avoids adding one explicit listener per concurrent
  // operation to the shared parent signal.
  return { signal: AbortSignal.any(active), cleanup: () => {} };
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? "Operation aborted" : String(reason));
  error.name = "AbortError";
  return error;
}

const DANGEROUS_COMMANDS = new Set([
  "rm",
  "mv",
  "cp",
  "chmod",
  "chown",
  "sudo",
  "dd",
  "mkfs",
  "format",
  "tee",
  "touch",
  "install",
  "ln",
]);

/** Commands whose normal invocation only reads or formats existing data. */
const PLAN_SAFE_COMMANDS = new Set([
  "basename", "cat", "cmp", "cut", "diff", "dirname", "echo", "file", "find",
  "grep", "head", "id", "ls", "md5sum", "pwd", "printf", "realpath", "readlink",
  "rg", "sha1sum", "sha256sum", "sort", "stat", "tail", "tr", "uniq", "uname",
  "wc", "which",
]);
const PLAN_SAFE_GIT_COMMANDS = new Set([
  "branch", "describe", "diff", "log", "ls-files", "remote", "rev-parse", "show", "status", "tag",
]);
const FIND_MUTATION_OPTIONS = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls",
]);
const SORT_ARGUMENT_OPTIONS = new Set(["k", "t", "T", "S"]);
const UNIQ_ARGUMENT_OPTIONS = new Set(["f", "s", "w"]);
const UNIQ_LONG_ARGUMENT_OPTIONS = ["skip-fields", "skip-chars", "skip-bytes", "check-chars"];
const FILE_ARGUMENT_OPTIONS = new Set(["e", "E", "f", "F", "m", "P"]);
const DIFF_ARGUMENT_OPTIONS = new Set(["C", "D", "F", "I", "L", "S", "U", "W", "x", "X"]);
const GIT_BRANCH_MUTATION_OPTIONS = new Set(["d", "D", "m", "M", "c", "C", "u"]);
const GIT_TAG_MUTATION_OPTIONS = new Set(["d", "a", "s", "u", "f", "m", "F", "e"]);

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);
const ENV_WRAPPERS = new Set(["env"]);
const COMMAND_SEPARATOR_TOKENS = new Set([";", "&&", "||", "|", "|&", "&"]);
const OUTPUT_REDIRECTION_TOKENS = new Set([">", ">>", ">|", ">&", "&>"]);

function optionsBeforeSeparator(tokens: readonly string[]): readonly string[] {
  const separator = tokens.indexOf("--");
  return separator < 0 ? tokens : tokens.slice(0, separator);
}

function longOptionName(token: string): string | undefined {
  if (!token.startsWith("--") || token === "--") return undefined;
  const equals = token.indexOf("=");
  return token.slice(2, equals < 0 ? undefined : equals);
}

function hasForbiddenLongOption(tokens: readonly string[], forbidden: readonly string[]): boolean {
  return tokens.some((token) => {
    const name = longOptionName(token);
    return name !== undefined && name.length > 0 && forbidden.some((option) => option.startsWith(name));
  });
}

function hasForbiddenShortOption(
  tokens: readonly string[],
  forbidden: ReadonlySet<string>,
  argumentOptions: ReadonlySet<string> = new Set(),
): boolean {
  for (const token of tokens) {
    if (!token.startsWith("-") || token.startsWith("--") || token === "-") continue;
    for (const option of token.slice(1)) {
      if (forbidden.has(option)) return true;
      // The rest of this token is this option's argument, not more flags.
      if (argumentOptions.has(option)) break;
    }
  }
  return false;
}

function positionalOperandCount(
  tokens: readonly string[],
  shortArgumentOptions: ReadonlySet<string>,
  longArgumentOptions: readonly string[],
): number {
  let count = 0;
  let optionsEnded = false;
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith("--")) {
      const name = longOptionName(token);
      if (name && !token.includes("=") && longArgumentOptions.some((option) => option.startsWith(name))) {
        skipNext = true;
      }
      continue;
    }
    if (!optionsEnded && token.startsWith("-") && token !== "-") {
      for (const option of token.slice(1)) {
        if (shortArgumentOptions.has(option)) {
          if (option === token.at(-1)) skipNext = true;
          break;
        }
      }
      continue;
    }
    count += 1;
  }
  return count;
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let mode: "plain" | "single" | "double" = "plain";

  const pushCurrent = () => {
    if (current) {
      tokens.push(current);
      current = "";
    }
  };

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;

    if (mode === "single") {
      if (char === "'") {
        mode = "plain";
      } else {
        current += char;
      }
      continue;
    }

    if (mode === "double") {
      if (char === '"') {
        mode = "plain";
        continue;
      }
      if (char === "\\" && index + 1 < command.length) {
        current += command[++index]!;
        continue;
      }
      current += char;
      continue;
    }

    if (char === "\\" && (command[index + 1] === "\n" || command[index + 1] === "\r")) {
      if (command[index + 1] === "\r" && command[index + 2] === "\n") index += 2;
      else index++;
      continue;
    }

    if (char === "\n" || char === "\r") {
      pushCurrent();
      if (char === "\r" && command[index + 1] === "\n") index++;
      tokens.push(";");
      continue;
    }

    if (/\s/.test(char)) {
      pushCurrent();
      continue;
    }

    if (char === "'") {
      mode = "single";
      continue;
    }

    if (char === '"') {
      mode = "double";
      continue;
    }

    if (char === "\\" && index + 1 < command.length) {
      current += command[++index]!;
      continue;
    }

    if (char === ";") {
      pushCurrent();
      tokens.push(";");
      continue;
    }

    if (char === "&") {
      pushCurrent();
      if (command[index + 1] === "&") {
        tokens.push("&&");
        index++;
      } else if (command[index + 1] === ">") {
        tokens.push("&>");
        index++;
      } else {
        tokens.push("&");
      }
      continue;
    }

    if (char === "|") {
      pushCurrent();
      if (command[index + 1] === "|") {
        tokens.push("||");
        index++;
      } else if (command[index + 1] === "&") {
        tokens.push("|&");
        index++;
      } else {
        tokens.push("|");
      }
      continue;
    }

    if (char === ">") {
      pushCurrent();
      if (command[index + 1] === ">") {
        tokens.push(">>");
        index++;
      } else if (command[index + 1] === "|") {
        tokens.push(">|");
        index++;
      } else if (command[index + 1] === "&") {
        tokens.push(">&");
        index++;
      } else {
        tokens.push(">");
      }
      continue;
    }

    if (char === "<") {
      pushCurrent();
      if (command[index + 1] === "<") {
        tokens.push("<<");
        index++;
      } else {
        tokens.push("<");
      }
      continue;
    }

    current += char;
  }

  pushCurrent();
  return tokens;
}

function analyzeShellCommand(command: string, depth = 0): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;
  if (depth > 4) return true;

  // Command substitutions and process substitutions can execute another
  // command inside an otherwise read-only argument.
  if (/`|\$\(|(?:^|\s)[<>]\s*\(/.test(trimmed)) return true;

  const tokens = tokenizeShellCommand(trimmed);
  if (tokens.length === 0) return true;

  const segments: string[][] = [];
  let segment: string[] = [];
  for (const token of tokens) {
    if (COMMAND_SEPARATOR_TOKENS.has(token)) {
      if (segment.length > 0) segments.push(segment);
      segment = [];
      continue;
    }
    segment.push(token);
  }
  if (segment.length > 0) segments.push(segment);

  for (const segmentTokens of segments) {
    if (segmentTokens.some((token) => OUTPUT_REDIRECTION_TOKENS.has(token))) return true;

    const [firstToken, ...rest] = segmentTokens;
    if (!firstToken) continue;
    const commandName = firstToken.toLowerCase();

    if (DANGEROUS_COMMANDS.has(commandName)) return true;

    if (SHELL_WRAPPERS.has(commandName)) {
      const cIndex = rest.findIndex((token) =>
        token === "-c" ||
        token === "--command" ||
        token === "--exec" ||
        /^-[^-]*c[^-]*$/.test(token),
      );
      if (cIndex < 0) return true;
      const nested = rest[cIndex + 1];
      if (!nested || analyzeShellCommand(nested, depth + 1)) return true;
      continue;
    }

    if (ENV_WRAPPERS.has(commandName)) {
      // Environment overrides such as BASH_ENV and PATH can change what a
      // nested command executes. Keep env wrappers out of Plan mode.
      return true;
    }

    if (commandName === "git") {
      const subcommand = rest[0]?.toLowerCase();
      const arguments_ = rest.slice(1);
      if (!subcommand || !PLAN_SAFE_GIT_COMMANDS.has(subcommand)) return true;
      const optionTokens = optionsBeforeSeparator(arguments_);
      if (hasForbiddenLongOption(optionTokens, ["output", "ext-diff", "textconv"])) return true;
      if (subcommand === "branch") {
        if (hasForbiddenLongOption(optionTokens, [
          "delete", "move", "copy", "edit-description", "set-upstream-to", "unset-upstream",
        ])) return true;
        if (hasForbiddenShortOption(optionTokens, GIT_BRANCH_MUTATION_OPTIONS)) return true;
        const hasListFlag = hasForbiddenShortOption(optionTokens, new Set(["l"]))
          || hasForbiddenLongOption(optionTokens, ["list"]);
        const separator = arguments_.indexOf("--");
        const hasTrailingOperand = separator >= 0 && arguments_.length > separator + 1;
        if (!hasListFlag && (hasTrailingOperand || optionTokens.some((token) => !token.startsWith("-")))) return true;
      }
      if (subcommand === "tag") {
        if (hasForbiddenLongOption(optionTokens, [
          "delete", "annotate", "sign", "local-user", "message", "file", "edit",
        ])) return true;
        if (hasForbiddenShortOption(optionTokens, GIT_TAG_MUTATION_OPTIONS)) return true;
        const hasListFlag = hasForbiddenShortOption(optionTokens, new Set(["l"]))
          || hasForbiddenLongOption(optionTokens, ["list"]);
        if (!hasListFlag && arguments_.length > 0) return true;
      }
      if (subcommand === "remote" && arguments_.some((token) => token !== "-v" && token !== "--verbose")) return true;
      continue;
    }

    if (!PLAN_SAFE_COMMANDS.has(commandName)) return true;
    if (commandName === "find" && rest.some((token) => FIND_MUTATION_OPTIONS.has(token.toLowerCase()))) return true;
    const commandOptions = optionsBeforeSeparator(rest);
    if (commandName === "rg" && hasForbiddenLongOption(commandOptions, ["pre", "hostname-bin"])) return true;
    if (commandName === "sort") {
      if (hasForbiddenLongOption(commandOptions, ["output", "compress-program"])) return true;
      if (hasForbiddenShortOption(commandOptions, new Set(["o"]), SORT_ARGUMENT_OPTIONS)) return true;
    }
    if (commandName === "uniq"
      && positionalOperandCount(rest, UNIQ_ARGUMENT_OPTIONS, UNIQ_LONG_ARGUMENT_OPTIONS) > 1) return true;
    if (commandName === "file") {
      if (hasForbiddenLongOption(commandOptions, ["compile"])) return true;
      if (hasForbiddenShortOption(commandOptions, new Set(["C"]), FILE_ARGUMENT_OPTIONS)) return true;
    }
    if (commandName === "diff") {
      if (hasForbiddenLongOption(commandOptions, ["paginate"])) return true;
      if (hasForbiddenShortOption(commandOptions, new Set(["l"]), DIFF_ARGUMENT_OPTIONS)) return true;
    }
  }

  return false;
}

function isDangerousBashCommand(command: string): boolean {
  return analyzeShellCommand(command);
}

/**
 * Plan-mode policy: analysis only.
 *
 * The decision is derived from resolved execution capabilities rather than a
 * hardcoded tool-name list. A name list silently allows any extension whose
 * name nobody remembered to add; capabilities are the contract a tool actually
 * declares (see `ToolCapabilities`), so a custom `writeWorkspace` tool can no
 * longer pass because it is called something new.
 *
 * Deliberate carve-outs:
 * - Shell tools keep the precise command analyzer: the coarse capability
 *   regexes would flag `grep rm README.md`, which is a read.
 * - Network/web tools stay allowed: reading the web is analysis, not a
 *   workspace mutation.
 * - MCP tools stay blocked regardless of declared capabilities: a remote
 *   server's declaration is not evidence about what it actually does.
 */
function planModeDecision(
  tool: Tool,
  args: Record<string, unknown>,
): { allowed: boolean; risk: PermissionRisk } {
  if (tool.source?.kind === "mcp") return { allowed: false, risk: "high" };

  if (tool.name === "bash" || tool.name === "bg_start") {
    // A template-only bg_start hides its command until the manager expands it.
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return { allowed: false, risk: "high" };
    return isDangerousBashCommand(command)
      ? { allowed: false, risk: "high" }
      : { allowed: true, risk: "safe" };
  }

  const capabilities = resolveToolCapabilities(tool, args);
  if (capabilities.writeWorkspace || capabilities.destructive || capabilities.executeProcess) {
    return { allowed: false, risk: "high" };
  }
  return { allowed: true, risk: "safe" };
}

const ASK_SAFE_SESSION_TOOLS = new Set([
  "ask_user",
  "request_permission_mode",
  "subagent_tasks",
  "subagent_output",
  "subagent_wait",
  "todo_write",
  "trigger_list",
  "workspace_snapshot",
]);

export function getRiskLevel(
  tool: Tool,
  args: Record<string, unknown>,
  mode: PermissionMode,
): "safe" | "medium" | "high" {
  // Plan mode: analysis only. Writes and dangerous shell stay high risk.
  if (mode === "plan") return planModeDecision(tool, args).risk;

  if (mode === "ask") {
    if (tool.source?.kind === "mcp") return "high";
    if (tool.name === "bash") {
      const command = typeof args.command === "string" ? args.command : "";
      return isDangerousBashCommand(command) ? "high" : "medium";
    }
    const capabilities = resolveToolCapabilities(tool, args);
    if (capabilities.writeWorkspace || capabilities.destructive || capabilities.executeProcess) return "high";
    if (capabilities.requiresApproval || capabilities.network || capabilities.externalData) return "medium";
    if (capabilities.readWorkspace || ASK_SAFE_SESSION_TOOLS.has(tool.name)) return "safe";
    // Unknown extension tools have no trustworthy read-only contract; require
    // a decision instead of treating missing capabilities as proof of safety.
    return "high";
  }

  // Bypass mode: skip user approval but still respect path sandbox.
  // The actual path validation happens in tool implementations (read.ts, write.ts, etc.)
  // This function only determines if user approval is needed.
  return "safe";
}

export class PermissionManager {
  private readonly pending = new Map<string, Pending>();
  private readonly activeTurns = new Set<ActiveTurn>();
  private readonly allowAsk: boolean;
  private mode: PermissionMode;
  private revision = 0;

  /** Optional callback for permission audit logging. */
  onPermissionEvent?: (event: { type: "request" | "allow" | "deny"; request: PermissionRequest }) => void;

  /**
   * Optional callback for permission-mode changes.
   *
   * Separate from `onPermissionEvent` because a mode change is a policy
   * decision, not a tool approval: it has no request id and it can be triggered
   * by a model request that the human then confirmed.
   */
  onModeChange?: (event: {
    previousMode: PermissionMode;
    mode: PermissionMode;
    previousRevision: number;
    revision: number;
    interrupted: boolean;
    source: PermissionModeChangeSource;
    /** Model-supplied justification, present when `source === "model_request"`. */
    reason?: string;
  }) => void;

  constructor(mode: PermissionMode = "plan", options: PermissionManagerOptions = {}) {
    this.allowAsk = options.allowAsk ?? false;
    if (mode === "ask" && !this.allowAsk) throw new Error(askPermissionModeMessage());
    this.mode = mode;
  }

  private emitPermissionEvent(event: { type: "request" | "allow" | "deny"; request: PermissionRequest }): void {
    try {
      this.onPermissionEvent?.(event);
    } catch {
      // An audit sink must never strand or authorize a pending tool call.
    }
  }

  setMode(mode: PermissionMode, source: PermissionModeChangeSource = "user", reason?: string): PermissionModeChange {
    if (mode === "ask" && !this.allowAsk) throw new Error(askPermissionModeMessage());
    const previousMode = this.mode;
    const previousRevision = this.revision;
    if (this.mode === mode) {
      return {
        changed: false,
        previousMode,
        mode,
        previousRevision,
        revision: this.revision,
        interrupted: false,
      };
    }
    this.mode = mode;
    this.revision += 1;
    const reason_ = new PermissionModeChangedError(previousMode, mode, previousRevision, this.revision);
    let interrupted = false;
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId);
      pending.cleanup?.();
      pending.reject(reason_);
      interrupted = true;
    }
    for (const active of this.activeTurns) {
      interrupted = true;
      if (!active.controller.signal.aborted) active.controller.abort(reason_);
    }
    try {
      this.onModeChange?.({
        previousMode,
        mode,
        previousRevision,
        revision: this.revision,
        interrupted,
        source,
        ...(reason !== undefined ? { reason } : {}),
      });
    } catch {
      // An audit sink must never fail the policy change it records.
    }
    return {
      changed: true,
      previousMode,
      mode,
      previousRevision,
      revision: this.revision,
      interrupted,
    };
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  getRevision(): number {
    return this.revision;
  }

  beginTurn(
    sessionId: string,
    onRequest: (request: PermissionRequest) => void,
    externalSignal?: AbortSignal,
  ): PermissionTurnContext {
    const mode = this.mode;
    const revision = this.revision;
    const controller = new AbortController();
    const merged = mergeAbortSignals(controller.signal, externalSignal);
    const active: ActiveTurn = { sessionId, revision, controller };
    this.activeTurns.add(active);
    let closed = false;

    const assertCurrent = () => {
      if (this.revision !== revision || this.mode !== mode) {
        throw new PermissionModeChangedError(mode, this.mode, revision, this.revision);
      }
      if (merged.signal.aborted) throw abortError(merged.signal.reason);
    };

    const authorize = async (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => {
      assertCurrent();
      const combined = mergeAbortSignals(merged.signal, signal);
      try {
        await this.authorizeAtRevision(sessionId, mode, revision, tool, args, combined.signal, onRequest);
        assertCurrent();
      } finally {
        combined.cleanup();
      }
    };

    return {
      mode,
      revision,
      signal: merged.signal,
      authorize,
      execute: async (tool, args, signal, beforeExecute, options) => {
        await authorize(tool, args, signal);
        assertCurrent();
        await beforeExecute?.();
        assertCurrent();
        const combined = mergeAbortSignals(merged.signal, signal);
        try {
          assertCurrent();
          const result = await tool.execute(args, combined.signal, options);
          // A tool may ignore AbortSignal and finish after a mode switch. Do
          // not let that stale result advance the old turn.
          assertCurrent();
          return result;
        } finally {
          combined.cleanup();
        }
      },
      assertCurrent,
      close: () => {
        if (closed) return;
        closed = true;
        this.activeTurns.delete(active);
        if (!controller.signal.aborted) {
          controller.abort(Object.assign(new Error("Permission turn closed"), { name: "AbortError" }));
        }
        merged.cleanup();
      },
    };
  }

  /** Serialize state for persistence (mode only). */
  serialize(): string {
    return JSON.stringify({ mode: this.mode });
  }

  /** Deserialize state from JSON string. */
  deserialize(data: string): void {
    try {
      const parsed = JSON.parse(data) as { mode: unknown };
      const nextMode = isPermissionMode(parsed.mode) ? parsed.mode : "plan";
      if (nextMode !== this.mode) this.setMode(nextMode);
    } catch {
      // Ignore deserialization errors; fall back to defaults
    }
  }

  async authorize(
    sessionId: string,
    tool: Tool,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onRequest: (request: PermissionRequest) => void,
  ): Promise<void> {
    const mode = this.mode;
    const revision = this.revision;
    await this.authorizeAtRevision(sessionId, mode, revision, tool, args, signal, onRequest);
  }

  private assertRevision(mode: PermissionMode, revision: number): void {
    if (this.mode !== mode || this.revision !== revision) {
      throw new PermissionModeChangedError(mode, this.mode, revision, this.revision);
    }
  }

  private async authorizeAtRevision(
    sessionId: string,
    mode: PermissionMode,
    revision: number,
    tool: Tool,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onRequest: (request: PermissionRequest) => void,
  ): Promise<void> {
    this.assertRevision(mode, revision);
    if (signal?.aborted) throw abortError(signal.reason);

    // Bypass mode: auto-allow everything.
    if (mode === "bypass") {
      this.emitPermissionEvent({
        type: "allow",
        request: {
          id: `perm_${randomUUID()}`,
          sessionId,
          tool: tool.name,
          arguments: args,
          risk: "safe",
          source: tool.source,
        },
      });
      return;
    }

    // Plan mode: analysis only. Never execute writes or dangerous shell.
    // The decision comes from resolved capabilities so a custom tool that
    // declares `writeWorkspace`/`executeProcess` cannot slip through just
    // because its name is not in the legacy list.
    if (mode === "plan") {
      const decision = planModeDecision(tool, args);
      if (decision.allowed) return;

      const request: PermissionRequest = {
        id: `perm_${randomUUID()}`,
        sessionId,
        tool: tool.name,
        arguments: args,
        risk: decision.risk,
        source: tool.source,
      };

      // Plan is analysis-only: audit the blocked call, but never open an
      // interactive approval prompt that could be "allowed" into execution.
      this.emitPermissionEvent({ type: "request", request });
      this.emitPermissionEvent({ type: "deny", request });
      throw new Error(
        `Permission denied for tool: ${tool.name} (plan mode is analysis-only; switch to bypass to execute)`,
      );
    }

    // Safe calls do not need a card; medium/high-risk calls need one fresh
    // decision each. No approval key is retained after a request resolves.
    const risk = getRiskLevel(tool, args, mode);
    if (risk === "safe") {
      this.emitPermissionEvent({
        type: "allow",
        request: {
          id: `perm_${randomUUID()}`,
          sessionId,
          tool: tool.name,
          arguments: args,
          risk,
          source: tool.source,
        },
      });
      return;
    }

    // The TUI has one visible card; fail closed rather than hiding a second
    // concurrent request behind it.
    if (this.pending.size > 0) throw new Error("Another tool permission request is already pending");
    const request: PermissionRequest = {
      id: `perm_${randomUUID()}`,
      sessionId,
      tool: tool.name,
      arguments: args,
      risk,
      source: tool.source,
    };
    this.emitPermissionEvent({ type: "request", request });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let removeAbort = () => {};
      const finish = (kind: "resolve" | "reject", error?: Error): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(request.id);
        removeAbort();
        if (kind === "resolve") resolve();
        else reject(error ?? new Error("Permission denied"));
      };
      const pending: Pending = {
        request,
        revision,
        resolve: () => finish("resolve"),
        reject: (error) => finish("reject", error),
        cleanup: () => removeAbort(),
      };
      this.pending.set(request.id, pending);
      if (signal) {
        const abort = () => pending.reject(abortError(signal.reason));
        signal.addEventListener("abort", abort, { once: true });
        removeAbort = () => signal.removeEventListener("abort", abort);
        if (signal.aborted) pending.reject(abortError(signal.reason));
      }
      if (!settled) {
        try {
          onRequest(request);
        } catch (error) {
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    this.assertRevision(mode, revision);
    if (signal?.aborted) throw abortError(signal.reason);
  }

  resolve(sessionId: string, requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || pending.request.sessionId !== sessionId) return false;
    if (pending.revision !== this.revision) return false;
    this.pending.delete(requestId);
    pending.cleanup?.();
    if (decision === "allow") {
      this.emitPermissionEvent({ type: "allow", request: pending.request });
      pending.resolve();
    } else {
      this.emitPermissionEvent({ type: "deny", request: pending.request });
      pending.reject(new Error(`Permission denied for tool: ${pending.request.tool}`));
    }
    return true;
  }

  rejectSession(sessionId: string): void {
    const reason = Object.assign(new Error("Session closed"), { name: "AbortError" });
    for (const active of this.activeTurns) {
      if (active.sessionId === sessionId && !active.controller.signal.aborted) active.controller.abort(reason);
    }
    for (const [id, pending] of this.pending) {
      if (pending.request.sessionId !== sessionId) continue;
      this.pending.delete(id);
      pending.reject(reason);
    }
  }
}
