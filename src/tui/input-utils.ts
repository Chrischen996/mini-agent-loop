import { isTokenStart, takeAtPath } from "../at-refs.ts";

/** Strip terminal control chars while keeping newlines, tabs, and Unicode text. */
export function sanitizeInput(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export type FileAcTrigger = {
  fragment: string;
  replaceFn: (chosen: string) => string;
};

export function extractFileAcTrigger(input: string): FileAcTrigger | null {
  const atTrigger = extractAtFileAcTrigger(input);
  if (atTrigger) return atTrigger;

  // /read|/ls|/find|/grep followed by a (possibly empty) path/pattern fragment.
  const slashMatch = input.match(/^\/(read|ls|find|grep)\s+(.*)$/i);
  if (slashMatch) {
    const fragment = slashMatch[2];
    const prefixLen = input.length - fragment.length;
    return {
      fragment,
      replaceFn: (chosen) => input.slice(0, prefixLen) + chosen,
    };
  }

  // Single bare words stay eligible for direct completion: the async candidate
  // lookup decides whether a matching file exists, so ordinary prose (which is
  // rejected below because it contains whitespace) never opens a picker.
  return extractBareFileAcTrigger(input);
}

export function extractBareFileAcTrigger(input: string): FileAcTrigger | null {
  const fragment = input.trim();
  if (!fragment) return null;
  if (/^\//.test(fragment)) return null;
  if (fragment.includes("@")) return null;
  if (/\s/.test(fragment)) return null;
  if (!/^[\p{L}\p{N}._/\\()+\-]+$/u.test(fragment)) return null;
  if (!/[\p{L}\p{N}]/u.test(fragment)) return null;
  // Only trigger file completion for actual paths: those containing a separator
  // or starting with ./ or ../.  Plain tokens like "package.json" or version
  // strings like "v1.2.3" must not open the picker.
  if (!/[\/\\]/.test(fragment) && !/^\.\.?\//.test(fragment)) return null;
  return {
    fragment,
    replaceFn: (chosen) => chosen,
  };
}

/** Collect every @path token; skip email-like word@word. */
export { parseAtRefs } from "../at-refs.ts";

export type AcMode =
  | "command"
  | "file"
  | "model"
  | "model-picker"
  | "session-list"
  | "resume-messages"
  | "background-task-list"
  | "background-task-actions"
  | "effort-picker"
  | "workspace-diff-files"
  | "model-setup"
  | "profile-name"
  | "profile-list"
  | "custom-model-setup"
  | "multi-agent-model"
  | "multi-agent-mode"
  | "multi-agent-roles"
  | "multi-agent-role-new"
  | "multi-agent-task"
  | "role-setup"
  | null;

export type PromptPlaceholderContext = {
  busy?: boolean;
  acMode?: AcMode;
  /** Field the model-setup overlay is editing, when that overlay is open. */
  modelSetupField?: string;
};

/**
 * The hint an empty prompt shows.
 *
 * The Ink prompt uses this cascade for `/model` search, API-key entry, and
 * the idle composer, so each empty field shows a useful hint.
 */
export function promptPlaceholder(context: PromptPlaceholderContext = {}): string {
  if (context.busy) return "Working; Enter queues \u00b7 Ctrl+Enter or /now steers";
  switch (context.acMode) {
    case "model-picker":
      return "Search models";
    case "model-setup":
      if (context.modelSetupField === "deleteConfirm") return "y to delete this model, n to cancel";
      if (context.modelSetupField === "protocol") return "Request/response format: ↑↓ choose Model default, Chat Completions, Responses, or Messages";
      return context.modelSetupField === "baseUrl"
        ? "Enter Base URL"
        : "Enter API key (or leave blank for env)";
    case "profile-name":
      return "Enter a profile name (for example coding-fast)";
    case "custom-model-setup":
      if (context.modelSetupField === "provider") return "Enter a provider id (for example my-gateway)";
      if (context.modelSetupField === "baseUrl") return "Enter Base URL";
      if (context.modelSetupField === "apiKey") return "Enter API key";
      if (context.modelSetupField === "protocol") return "Default request/response format: ↑↓ Chat Completions, Responses, or Messages, Enter confirm";
      if (context.modelSetupField === "modelId") return "Enter model id (optional; Enter discovers models from /models)";
      if (context.modelSetupField === "reasoning") return "Reasoning? ↑↓ No/Yes, Enter confirm (or type no/yes/all/list)";
      if (context.modelSetupField === "displayName") return "Enter a custom model name (optional; Enter keeps the provider id)";
      if (context.modelSetupField === "thinkingLevel") return "Default thinking level: ↑↓ off or an enabled level, Enter confirm";
      return "Default thinking level: off, minimal, low, medium, high, xhigh, max, or ultra";
    case "profile-list":
      return "↑↓ select profile, Enter activate";
    case "multi-agent-model":
      return "Enter a model ID (e.g. deepseek/deepseek-v4-flash), or press Enter to use the current model";
    case "multi-agent-mode":
      return "Choose a mode: 1) planner_worker_reviewer  2) agent_turn — enter a number and press Enter";
    case "multi-agent-roles":
      return "Choose a model for each role (0=inherit main model, 1..n=existing profiles, n+1=create new)";
    case "multi-agent-role-new":
      return "New model profile: enter modelId → baseUrl → apiKey";
    case "multi-agent-task":
      return "Describe the task and press Enter to start the multi-agent workflow";
    default:
      return "Message, /command, or @file reference";
  }
}

/** Enter accepts a candidate only for list-style autocomplete modes. */
export function shouldAcceptAutocompleteOnEnter(acMode: AcMode): boolean {
  return acMode === "command"
    || acMode === "file"
    || acMode === "model"
    || acMode === "model-picker"
    || acMode === "session-list"
    || acMode === "resume-messages"
    || acMode === "background-task-list"
    || acMode === "background-task-actions"
    || acMode === "workspace-diff-files";
}

function extractAtFileAcTrigger(input: string): FileAcTrigger | null {
  // @path at a token boundary. Allow trailing spaces while the user is still
  // typing a spaced filename, but do not swallow later sentence text.
  const atIdx = input.lastIndexOf("@");
  if (atIdx >= 0 && isTokenStart(input, atIdx)) {
    const after = input.slice(atIdx + 1);
    const path = takeAtPath(input, atIdx + 1);
    const rest = after.slice(path.length);
    if (rest === "" || /^[ \t]+$/.test(rest)) {
      return {
        fragment: after,
        replaceFn: (chosen) => input.slice(0, atIdx) + "@" + chosen,
      };
    }
  }
  return null;
}

