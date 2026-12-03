/**
 * Guard layer — the single derivation point from workflow phase to
 * permission mode and tool set.
 *
 * The permission system itself stays phase-unaware (PermissionManager knows
 * nothing about plans); this module sits one level above it and is the only
 * place allowed to translate "which phase is the session in" into "which
 * mode and tools may the turn use".
 *
 * Invariants:
 * - planning/review phases force `plan` mode and filter to read-only tools,
 *   regardless of what mode the caller requested;
 * - the acting phase forces `bypass` for the duration of an execution turn
 *   only — callers must restore the previous mode in a finally block;
 * - terminal phases (completed/cancelled/failed) or no phase leave the
 *   caller's requested mode untouched;
 * - `request_permission_mode` calls are rejected during planning/review so
 *   the model cannot self-escalate out of a read-only phase.
 */

import type { PermissionMode } from "../permissions.ts";
import type { Tool } from "../tools/types.ts";
import type { SessionPhase } from "./types.ts";

/**
 * Phases that hard-bind the session to `plan` mode with a read-only tool set.
 */
const READ_ONLY_PHASES: ReadonlySet<SessionPhase> = new Set(["planning", "review"]);

/**
 * Whether a tool is read-only.
 *
 * Derived from the tool's own `annotations.readOnlyHint` metadata so new
 * read-only tools are picked up automatically; local tools in this repo set
 * the hint accurately (see docs/security-model.md). MCP tools are never
 * considered read-only here regardless of their advertised hints, matching
 * the "MCP tools are never trusted by name" rule of the security model.
 */
export function isReadOnlyTool(tool: Tool): boolean {
  if (tool.source?.kind === "mcp") return false;
  return tool.annotations?.readOnlyHint === true;
}

/**
 * Whether the model may request a permission-mode change in this phase.
 * Planning and review are read-only phases; letting the model escalate from
 * inside them would bypass the plan-approval gate.
 */
export function phaseAllowsModeRequest(phase: SessionPhase | undefined): boolean {
  return phase === undefined || !READ_ONLY_PHASES.has(phase);
}

/**
 * The permission mode forced by the given phase, if any.
 * - planning/review → "plan"
 * - acting → "bypass" (execution turn only; callers must restore afterwards)
 * - terminal phases / no phase → undefined (respect the caller's mode)
 */
export function phaseForcedMode(phase: SessionPhase | undefined): PermissionMode | undefined {
  if (phase === undefined) return undefined;
  if (READ_ONLY_PHASES.has(phase)) return "plan";
  if (phase === "acting") return "bypass";
  return undefined;
}

/**
 * Resolve the effective mode and tool set for a turn.
 *
 * This is the single point every entrypoint (loop, server turn-runner, TUI
 * turn execution) must call before starting a turn: it returns the mode the
 * turn must run in and the filtered tool provider contents.
 */
export function applyPhaseGuard(
  phase: SessionPhase | undefined,
  requested: PermissionMode,
  tools: readonly Tool[],
): { mode: PermissionMode; tools: Tool[] } {
  const forced = phaseForcedMode(phase);
  if (forced === undefined) {
    return { mode: requested, tools: [...tools] };
  }
  if (forced === "plan") {
    return { mode: forced, tools: tools.filter(isReadOnlyTool) };
  }
  return { mode: forced, tools: [...tools] };
}
