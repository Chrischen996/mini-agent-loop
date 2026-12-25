import { createBashTool } from "./bash.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";
import { createEditTool, createFindTool, createGrepTool, createLsTool } from "./workspace-tools.ts";
import type { Tool, ToolProvider } from "./types.ts";
import { createRepositoryStoreFromEnv, RepositoryStore } from "../codebase/repository-store.ts";
import { createCodebaseTools } from "../codebase/tools.ts";
import type { CodebaseSemanticProvider } from "../codebase/deepwiki-provider.ts";
import { createWebAccessTools } from "../web-access/index.ts";
import { createGitTools } from "./git.ts";
import { createValidationTool } from "./validation.ts";
import { createTodoWriteTool } from "./todo-write.ts";
import { createRequestPermissionModeTool } from "./mode-request.ts";
import { createBatchSearchTool } from "./batch-search.ts";
import { createApplyEditsTool } from "./apply-edits.ts";
import { createReadSpillTool } from "./read-spill.ts";
import { createQuickOutlineTool } from "./quick-outline.ts";
import { createWorkspaceSnapshotTool } from "./workspace-snapshot.ts";
import { createSandboxRunner, DEFAULT_SANDBOX_CONFIG, type SandboxConfig, type SandboxRunner } from "../sandbox/index.ts";
import { createBgTaskTools } from "../bg-tasks/tools.js";
import { BgTaskManager, stableBgTaskInstanceId } from "../bg-tasks/manager.js";
import { createTriggerTools } from "../triggers/tools.ts";
import type { TriggerManager } from "../triggers/manager.ts";
import { createAskUserTool } from "../communication/ask-user-tool.ts";
import { createDesktopTools, DESKTOP_TOOL_NAMES } from "./desktop.ts";

export type { JsonSchema, Tool, ToolCapabilities, ToolResult } from "./types.ts";
export type { ReadArgs } from "./read.ts";
export type { WriteArgs } from "./write.ts";
export type { SandboxConfig } from "../sandbox/index.ts";
export type { BashArgs } from "./bash.ts";
export type { TodoWriteArgs } from "./todo-write.ts";
export { createTodoWriteTool } from "./todo-write.ts";
export { createBgTaskTools } from "../bg-tasks/tools.js";
export { createBashTool } from "./bash.ts";
export { createReadTool } from "./read.ts";
export { createWriteTool } from "./write.ts";
export { createDocumentEditTool } from "./document-edit.ts";
export { createBatchSearchTool } from "./batch-search.ts";
export { createApplyEditsTool } from "./apply-edits.ts";
export { createReadSpillTool } from "./read-spill.ts";
export { createQuickOutlineTool } from "./quick-outline.ts";
export { createWorkspaceSnapshotTool, generateWorkspaceSnapshot, snapshotSection } from "./workspace-snapshot.ts";
export { createTriggerTools } from "../triggers/tools.ts";
export { createAskUserTool } from "../communication/ask-user-tool.ts";
export { createWebAccessTools } from "../web-access/index.ts";
export {
  createCopyTool,
  createDeleteTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createListTool,
  createLsTool,
  createMkdirTool,
  createMoveTool,
  createPatchTool,
  createSearchTool,
} from "./workspace-tools.ts";

export type ToolName =
  | "read" | "bash" | "edit" | "write" | "grep" | "find" | "ls"
  | "bg_start" | "bg_status" | "bg_logs" | "bg_send" | "bg_wait" | "bg_kill"
  | "bg_snapshot" | "bg_replay" | "bg_search_logs" | "bg_kill_by_tag" | "bg_status_by_tag"
  | "codebase_open" | "codebase_search" | "codebase_read" | "codebase_explain"
  | "web_search" | "fetch_content" | "get_search_content" | "source_check"
  | "spawn_agent" | "subagent" | "git_status" | "git_diff" | "git_checkpoint" | "git_undo" | "git_branch_isolate"
  | "validate_workspace" | "TodoWrite" | "request_permission_mode"
  | "batch_search" | "apply_edits" | "read_spill" | "quick_outline" | "workspace_snapshot"
  | "trigger_create" | "trigger_list" | "trigger_pause" | "trigger_delete" | "trigger_run"
  | "ask_user" | "desktop_screenshot" | "desktop_mouse" | "desktop_keyboard";

const WEB_ACCESS_TOOL_NAMES = new Set<ToolName>([
  "web_search",
  "fetch_content",
  "get_search_content",
  "source_check",
]);

export type ToolSelection = {
  tools?: ToolName[];
  excludeTools?: ToolName[];
};

const DEFAULT_TOOL_NAMES: ToolName[] = ["read", "bash", "edit", "write", "TodoWrite", "batch_search", "apply_edits", "read_spill", "quick_outline"];

function selectTools(all: Tool[], selection: ToolSelection): Tool[] {
  const selected = selection.tools ?? DEFAULT_TOOL_NAMES;
  const excluded = new Set(selection.excludeTools ?? []);
  return all.filter((tool) => selected.includes(tool.name as ToolName) && !excluded.has(tool.name as ToolName));
}

/** Pi-compatible default: core coding tools plus the session-only TodoWrite tool. */
export function createDefaultTools(cwd: string, selection: ToolSelection = {}): Tool[] {
  return selectTools(createAllTools(cwd), selection);
}

type CoreToolOptions = {
  sandboxRunner?: SandboxRunner;
  sandboxConfig?: SandboxConfig;
  backgroundTaskManager?: BgTaskManager;
};

function createCoreTools(cwd: string, options: CoreToolOptions = {}): Tool[] {
  const bashTool = createBashTool(cwd, options.sandboxRunner
    ? { runner: options.sandboxRunner, config: { ...DEFAULT_SANDBOX_CONFIG, ...options.sandboxConfig } }
    : undefined, options.backgroundTaskManager);
  return [
    createReadTool(cwd) as Tool,
    bashTool as Tool,
    createEditTool(cwd) as Tool,
    createWriteTool(cwd) as Tool,
    createTodoWriteTool() as Tool,
    createGrepTool(cwd) as Tool,
    createFindTool(cwd) as Tool,
    createLsTool(cwd) as Tool,
    createBatchSearchTool(cwd) as Tool,
    createApplyEditsTool(cwd) as Tool,
    createReadSpillTool() as Tool,
    createQuickOutlineTool(cwd) as Tool,
  ];
}

function createGitAndValidationTools(cwd: string): Tool[] {
  return [...createGitTools(cwd), createValidationTool(cwd)];
}

/** All local coding-agent tools, before active-tool filtering. */
export function createAllTools(
  cwd: string,
  options: CoreToolOptions = {},
): Tool[] {
  return [...createCoreTools(cwd, options), ...createGitAndValidationTools(cwd), createWorkspaceSnapshotTool(cwd) as Tool];
}

export function createTools(
  cwd: string,
  options: ToolSelection & {
    codebase?: boolean;
    codebaseStore?: RepositoryStore;
    codebaseProvider?: CodebaseSemanticProvider;
    webAccess?: boolean;
    /** Existing runtime MCP tools available to the web search adapter. */
    mcpTools?: ToolProvider;
    /** Owning runtime's MCP authorization gate for web search calls. */
    mcpApproval?: (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<void>;
    /** Enable desktop_screenshot / desktop_mouse / desktop_keyboard. Off by default; pass `desktop: true` to opt in. */
    desktop?: boolean;
    /** Pre-created sandbox runner. Pass `undefined` for no sandbox. */
    sandboxRunner?: SandboxRunner;
    /** Original sandbox config (for reference in error messages). */
    sandboxConfig?: SandboxConfig;
    /** Inline sandbox config — creates a noop runner if provided (sync path). */
    sandbox?: SandboxConfig;
    /** Enables `bash` with `is_background` in the same task manager as bg_* tools. */
    backgroundTaskManager?: BgTaskManager;
    /**
     * Advertise `request_permission_mode` to the model. Interactive clients that
     * can render a one-key confirmation set this; headless entry points leave it
     * off because they have nowhere to ask.
     */
    modeRequest?: boolean;
    /**
     * Advertise `ask_user` to the model. Interactive clients that can render a
     * question set this; headless entry points leave it off for the same reason
     * as `modeRequest`.
     */
    askUser?: boolean;
    /**
     * Trigger manager for `trigger_*` tools. Omit to keep the model unable to
     * schedule unattended work (the default for headless and test entry points).
     */
    triggerManager?: TriggerManager;
  } = {},
): Tool[] {
  const baseTools = createCoreTools(cwd, {
    sandboxRunner: options.sandboxRunner,
    sandboxConfig: options.sandboxConfig ?? options.sandbox,
    backgroundTaskManager: options.backgroundTaskManager,
  });

  const tools = selectTools(baseTools, options);
  if (
    options.modeRequest
    && !options.excludeTools?.includes("request_permission_mode")
    && !tools.some((tool) => tool.name === "request_permission_mode")
  ) {
    tools.push(createRequestPermissionModeTool() as Tool);
  }
  if (
    options.askUser
    && !options.excludeTools?.includes("ask_user")
    && !tools.some((tool) => tool.name === "ask_user")
  ) {
    tools.push(createAskUserTool() as Tool);
  }
  if (options.triggerManager) {
    const triggerTools = createTriggerTools(options.triggerManager);
    const existing = new Set(tools.map((tool) => tool.name));
    tools.push(...triggerTools.filter((tool) =>
      !existing.has(tool.name) && !options.excludeTools?.includes(tool.name as ToolName)));
  }

  const selectedGit = options.tools
    ? options.tools.filter((name) => name.startsWith("git_") || name === "validate_workspace")
    : ["git_status", "git_diff", "git_checkpoint", "git_undo", "git_branch_isolate", "validate_workspace"] as ToolName[];
  const existingNames = new Set(tools.map((tool) => tool.name));
  tools.push(...createGitAndValidationTools(cwd).filter((tool) =>
    !existingNames.has(tool.name)
      && selectedGit.includes(tool.name as ToolName)
      && !options.excludeTools?.includes(tool.name as ToolName)));
  const explicitSelection = options.tools;
  const codebaseNames = new Set(["codebase_open", "codebase_search", "codebase_read", "codebase_explain"]);
  const selectedCodebase = explicitSelection ? explicitSelection.filter((name) => codebaseNames.has(name)) : [...codebaseNames];
  if (options.codebase !== false) {
    tools.push(...createCodebaseTools(
      options.codebaseStore ?? createRepositoryStoreFromEnv(),
      { semanticProvider: options.codebaseProvider },
    ).filter((tool) => selectedCodebase.includes(tool.name as ToolName) && !options.excludeTools?.includes(tool.name as ToolName)));
  }
  if (options.webAccess !== false) {
    const selectedWeb = explicitSelection
      ? explicitSelection.filter((name) => WEB_ACCESS_TOOL_NAMES.has(name))
      : [...WEB_ACCESS_TOOL_NAMES];
    tools.push(...createWebAccessTools(cwd, {
      ...(options.mcpTools ? { mcpTools: options.mcpTools } : {}),
      ...(options.mcpApproval ? { mcpApproval: options.mcpApproval } : {}),
    }).filter((tool) =>
      selectedWeb.includes(tool.name as ToolName) && !options.excludeTools?.includes(tool.name as ToolName)));
  }
  if (options.desktop === true) {
    const selectedDesktop: string[] = explicitSelection
      ? explicitSelection.filter((name) => (DESKTOP_TOOL_NAMES as readonly string[]).includes(name))
      : [...DESKTOP_TOOL_NAMES];
    tools.push(...createDesktopTools().filter((tool) =>
      selectedDesktop.includes(tool.name) && !options.excludeTools?.includes(tool.name as ToolName)));
  }
  return tools;
}

/**
 * Async variant that initializes a sandbox runner (Docker/Node) and returns
 * tools with the bash command routed through it.
 *
 * Use this from `server.ts` and other async bootstrap contexts. The returned
 * `cleanup` function must be called on shutdown to remove lingering containers.
 */
export async function createToolsWithSandbox(
  cwd: string,
  options: ToolSelection & {
    codebase?: boolean;
    codebaseStore?: RepositoryStore;
    codebaseProvider?: CodebaseSemanticProvider;
    webAccess?: boolean;
    mcpTools?: ToolProvider;
    mcpApproval?: (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<void>;
    sandbox?: SandboxConfig;
    backgroundTaskManager?: BgTaskManager;
  } = {},
): Promise<{ tools: Tool[]; cleanup: () => Promise<void> }> {
  let sandboxRunner: SandboxRunner | undefined;
  if (options.sandbox) {
    sandboxRunner = await createSandboxRunner(options.sandbox);
  }

  const tools = createTools(cwd, {
    ...options,
    sandboxRunner,
    sandboxConfig: options.sandbox,
  });

  const cleanup = async () => {
    if (sandboxRunner) await sandboxRunner.cleanup();
  };
  return { tools, cleanup };
}

/**
 * Create background-task tools and a manager instance for a project cwd.
 *
 * The returned `dispose` function must be called on shutdown to close
 * file watchers and clear timers.
 */
export async function createBgTaskSuite(
  cwd: string,
  options: { instanceId?: string; backend?: "auto" | "tmux" | "process" } = {},
): Promise<{ tools: Tool[]; manager: BgTaskManager; dispose: () => void }> {
  const instanceId = options.instanceId ?? stableBgTaskInstanceId(cwd);
  const manager = new BgTaskManager(cwd, instanceId, undefined, { backend: options.backend });
  await manager.initialize();
  const tools = createBgTaskTools(manager);
  return { tools, manager, dispose: () => manager.dispose() };
}
