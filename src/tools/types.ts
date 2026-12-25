import type { MessageContent } from "../types.ts";
import type { TodoItem } from "../todo.ts";

export type JsonSchema = Record<string, unknown>;

export type ToolResult = {
  /** Text and/or image parts (string still allowed). */
  content: MessageContent;
  isError?: boolean;
  /** Machine-readable outcome for tool consumers; content remains the model-facing explanation. */
  structuredContent?: Record<string, unknown>;
  /** Present when the tool completed but the result is incomplete or truncated. */
  partial?: boolean;
  files?: FileArtifact[];
  /** Structured session-state update consumed by the agent loop. */
  todoUpdate?: TodoItem[];
  /**
   * Structured request to change the session permission mode. The tool never
   * switches the mode itself: the client surfaces a one-key confirmation and
   * the permission manager performs the switch, so plan mode stays a human
   * decision instead of something the model can grant itself.
   */
  modeRequest?: {
    /** Mode the model asks the user to enable. */
    mode: "plan" | "bypass";
    /** One-line justification shown in the confirmation card. */
    reason: string;
  };
  /**
   * Structured question for the user (see the `ask_user` tool). Like
   * `modeRequest`, the tool only records the intent: the client renders the
   * question and the answer arrives as the next user turn, so nothing here can
   * change session state on its own.
   */
  askUser?: {
    question: string;
    title?: string;
    options?: string[];
    recommended?: number[];
    multiSelect?: boolean;
    reason?: string;
  };
};

/** Caller-owned execution identity passed to tools at invocation time. */
export type ToolExecutionOptions = {
  signal?: AbortSignal;
  /** Active permission mode for tools that make nested permission-sensitive calls. */
  permissionMode?: "plan" | "ask" | "bypass";
  /** Session project cwd. Relative filesystem paths resolve from this directory. */
  cwd?: string;
  /** Stable conversation identity for session-owned background work. */
  sessionId?: string;
};

export type FileArtifact = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  reused?: boolean;
};

export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * Execution capabilities are policy input, not user-facing tool hints.
 * Undefined fields are resolved conservatively from the tool name/source.
 */
export type ToolCapabilities = {
  readWorkspace?: boolean;
  writeWorkspace?: boolean;
  executeProcess?: boolean;
  network?: boolean;
  externalData?: boolean;
  destructive?: boolean;
  requiresApproval?: boolean;
  idempotent?: boolean;
};

export type ToolSource =
  | { kind: "local" }
  | { kind: "web"; package: "pi-web-access" }
  | { kind: "mcp"; serverId: string; toolName: string };

export type Tool<TArgs = Record<string, unknown>> = {
  name: string;
  /** Additional call names accepted for backwards-compatible dispatch. */
  aliases?: readonly string[];
  description: string;
  displayName?: string;
  source?: ToolSource;
  /** Advisory metadata only. Never use remote hints as an authorization decision. */
  annotations?: ToolAnnotations;
  capabilities?: ToolCapabilities;
  /** OpenAI function parameters object (JSON Schema). */
  parameters: JsonSchema;
  execute: (args: TArgs, signal?: AbortSignal, options?: ToolExecutionOptions) => Promise<ToolResult>;
};

export type ToolProvider = Tool[] | (() => Tool[]);

export function resolveToolProvider(provider: ToolProvider): Tool[] {
  return typeof provider === "function" ? provider() : provider;
}

export function findToolForCall<T extends Tool>(tools: readonly T[], name: string): T | undefined {
  return tools.find((tool) => tool.name === name)
    ?? tools.find((tool) => tool.aliases?.includes(name));
}
