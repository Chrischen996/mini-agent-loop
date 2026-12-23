/**
 * Transcript size limits shared by the TUI renderer and session persistence.
 *
 * These live in a dependency-free leaf module on purpose: `state.ts` (renderer
 * policy) and `AgentSessionApp.tsx` (persistence) both need the same numbers,
 * and `state.ts` cannot import from `session-restore.ts` without a cycle.
 * Keeping one definition here stops the "alternate keeps 2000" default from
 * drifting away from the snapshot cap it is meant to match.
 */

/**
 * Cap persisted message count to keep session files bounded on very long
 * sessions. The alternate layout's in-memory window uses the same value, so
 * every row it can page back to is also restorable from the snapshot.
 */
export const MAX_PERSISTED_MESSAGES = 2_000;

/**
 * In-memory model-history cap: keep the conversation productive without
 * letting the raw AgentMessage array grow past what two context windows hold.
 */
export const MAX_IN_MEMORY_MESSAGES = 2_500;

/**
 * Byte budget for the serialized snapshot. Oversized tool-result payloads
 * (read outputs, logs, base64 images) dominate real session sizes, so the
 * tail is trimmed by bytes after the count cap.
 */
export const MAX_PERSISTED_BYTES = 4_000_000;
