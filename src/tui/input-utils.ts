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

/** Path atom: letters (incl. CJK), digits, and common filename punctuation. */
const PATH_ATOM_RE = /[\p{L}\p{N}._/\\()+\-]+/uy;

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
export function parseAtRefs(input: string): string[] {
  const refs: string[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== "@" || !isTokenStart(input, i)) continue;
    const path = takeAtPath(input, i + 1);
    if (path) refs.push(path);
    i += path.length;
  }
  return refs;
}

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
      return context.modelSetupField === "baseUrl"
        ? "Enter Base URL"
        : "Enter API key (or leave blank for env)";
    case "profile-name":
      return "Enter a profile name (for example coding-fast)";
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

function isTokenStart(input: string, index: number): boolean {
  return index === 0 || /\s/.test(input[index - 1]!);
}

/** Read one @ref: first atom, then space-separated pieces that still look like a path. */
function takeAtPath(input: string, start: number): string {
  const first = matchPathAtom(input, start);
  if (!first) return "";
  let end = start + first.length;

  while (end < input.length && isSpace(input[end]!)) {
    let next = end + 1;
    while (next < input.length && isSpace(input[next]!)) next++;
    const atom = matchPathAtom(input, next);
    if (!atom || !isPathContinuation(atom)) break;
    end = next + atom.length;
  }

  return input.slice(start, end);
}

function matchPathAtom(input: string, start: number): string {
  if (start >= input.length) return "";
  PATH_ATOM_RE.lastIndex = start;
  const match = PATH_ATOM_RE.exec(input);
  return match && match.index === start ? match[0] : "";
}

/** Continue after a space only for filename-like pieces, not English words. */
function isPathContinuation(atom: string): boolean {
  return /[./\\()+]|\P{ASCII}/u.test(atom);
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}
