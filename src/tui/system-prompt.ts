import path from "node:path";
import { loadInstructionBundle } from "../agents-md.ts";
import { getDataRoot } from "../session-store.ts";
import { MemoryStore } from "../orchestration/memory-store.ts";
import { isAutoMemoryEnabled } from "../memory/auto-memory.ts";
import { buildSystemPrompt, createAgentHistory, PERMISSION_MODE_MARKER } from "../loop.ts";
import { snapshotSection, generateWorkspaceSnapshot } from "../tools/workspace-snapshot.ts";
import type { PermissionMode } from "../permissions.ts";

export type TuiSystemPromptContext = {
  agentsMd?: string;
  memorySection?: string;
  workspaceSnapshot?: { generatedAt: number; content: string };
};

export function appendWorkspaceSnapshot(prompt: string, workspaceSnapshot?: { generatedAt: number; content: string }): string {
  if (!workspaceSnapshot) return prompt;
  const section = snapshotSection(workspaceSnapshot);
  // Insert BEFORE the [MODE] marker: applyPermissionModePrompt / applyPhasePrompt
  // rewrite only the segment after the marker in place, so a snapshot appended
  // after it would be silently dropped on the first mode sync.
  const markerIndex = prompt.indexOf(PERMISSION_MODE_MARKER);
  if (markerIndex >= 0) {
    return `${prompt.slice(0, markerIndex)}\n\n${section}\n${prompt.slice(markerIndex)}`;
  }
  return `${prompt}\n\n${section}`;
}

export async function loadTuiSystemPromptContext(cwd: string, workspaceSnapshot?: TuiSystemPromptContext["workspaceSnapshot"]): Promise<TuiSystemPromptContext> {
  const agentsMd = (await loadInstructionBundle(cwd)).content || undefined;
  const memoryStore = new MemoryStore(path.join(getDataRoot(), "memory", "records.json"));
  const memorySection = isAutoMemoryEnabled()
    ? await memoryStore.buildSystemMemoryPrompt().catch(() => undefined)
    : undefined;
  // Fresh sessions generate the snapshot here so the first system prompt is
  // complete; resumed sessions pass the persisted snapshot in instead (see
  // resumeSessionInTui), keeping the session-start baseline stable.
  const snapshot = workspaceSnapshot
    ?? await generateWorkspaceSnapshot(cwd)
      .then((content) => ({ generatedAt: Date.now(), content }))
      .catch(() => undefined);
  return { agentsMd, memorySection, workspaceSnapshot: snapshot };
}

export function buildTuiSystemPrompt(
  permissionMode: PermissionMode,
  context: TuiSystemPromptContext = {},
): string {
  // The Ink client renders the one-key confirmation card, so it is the one
  // interactive entry point that may name `request_permission_mode`.
  return appendWorkspaceSnapshot(buildSystemPrompt(permissionMode, context.agentsMd, context.memorySection, { modeRequest: true, askUser: true }), context.workspaceSnapshot);
}

export function createTuiAgentHistory(
  permissionMode: PermissionMode,
  context: TuiSystemPromptContext = {},
): ReturnType<typeof createAgentHistory> {
  return createAgentHistory(buildTuiSystemPrompt(permissionMode, context), permissionMode);
}
