import {
  PermissionManager,
  type PermissionMode,
  type PermissionTurnContext,
} from "../permissions.ts";
import type { Tool } from "../tools/types.ts";

export type ToolAuthorization = (
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<void>;

export type LoopPermissionBoundaryInput = {
  permissionMode?: PermissionMode;
  permissionTurn?: PermissionTurnContext;
  authorizeTool?: ToolAuthorization;
  signal?: AbortSignal;
  sessionId?: string;
};

export type LoopPermissionBoundary = {
  permissionMode: PermissionMode;
  permissionTurn?: PermissionTurnContext;
  authorizeTool?: ToolAuthorization;
  close: () => void;
};

export function mergeLoopSignals(...signals: (AbortSignal | undefined)[]): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  const active = [...new Set(
    signals.filter((value): value is AbortSignal => Boolean(value)),
  )];
  if (active.length === 0) return { cleanup: () => {} };
  if (active.length === 1) return { signal: active[0], cleanup: () => {} };
  return { signal: AbortSignal.any(active), cleanup: () => {} };
}

/**
 * Resolve one permission path for a loop run. Host-provided authorization stays
 * authoritative; otherwise an owned permission turn enforces the plan default
 * at the broker, including loop-generated validation and checkpoint tools.
 */
function createLoopPermissionBoundary(input: LoopPermissionBoundaryInput): LoopPermissionBoundary {
  const permissionMode = input.permissionTurn?.mode ?? input.permissionMode ?? "plan";
  if (input.permissionTurn || input.authorizeTool) {
    return {
      permissionMode,
      ...(input.permissionTurn ? { permissionTurn: input.permissionTurn } : {}),
      ...(input.authorizeTool ? { authorizeTool: input.authorizeTool } : {}),
      close: () => {},
    };
  }

  // Ask mode needs an interactive host to own the pending permission request.
  // PermissionManager's default options reject it for headless SDK callers.
  const manager = new PermissionManager(permissionMode);
  const permissionTurn = manager.beginTurn(input.sessionId ?? "agent-loop", () => {}, input.signal);
  return {
    permissionMode,
    permissionTurn,
    close: () => permissionTurn.close(),
  };
}

export function prepareLoopPermission<T extends Omit<LoopPermissionBoundaryInput, "sessionId">>(
  input: T,
  sessionId?: string,
): {
  options: T & Pick<LoopPermissionBoundary, "permissionMode" | "permissionTurn" | "authorizeTool">;
  close: () => void;
} {
  const boundary = createLoopPermissionBoundary({ ...input, sessionId });
  return {
    options: {
      ...input,
      permissionMode: boundary.permissionMode,
      permissionTurn: boundary.permissionTurn,
      authorizeTool: boundary.authorizeTool,
    },
    close: boundary.close,
  };
}
