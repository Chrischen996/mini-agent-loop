/**
 * MCP status feature: the compact status-bar string for configured MCP servers
 * plus the required-server failure notice.
 *
 * This is the reference example for the TUI feature-folder convention. A
 * feature owns its state, its effects, and the hook the session component
 * calls, so adding one never means growing `AgentSessionApp.tsx`'s body:
 *
 *   src/tui/features/<feature>/
 *     index.ts        ← public surface: the hooks (and any pure helpers)
 *     use<Name>.ts    ← state + effects
 *
 * Rules for new features:
 * - The session component may only call the feature hooks and pass their
 *   results to JSX. No feature state or effect belongs in the component body.
 * - A feature must not import from `AgentSessionApp.tsx` (no cycles); it takes
 *   its inputs as hook arguments.
 * - Anything worth testing as pure logic goes in its own module next to the
 *   hook, not inline in the effect.
 */
export { useMcpStatus } from "./useMcpStatus.ts";
export { useMcpFailureNotice } from "./useMcpFailureNotice.ts";
