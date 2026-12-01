import { useEffect, useState } from "react";
import { formatMcpStatus } from "../../../mcp/status.ts";
import type { McpServerStatus } from "../../../mcp/types.ts";

/** How often the status bar re-reads while any server is still connecting. */
const CONNECTING_POLL_MS = 500;
/** Give up polling after this long even if a server never settles. */
const SETTLE_DEADLINE_MS = 30_000;

/**
 * Compact MCP status string for the status bar.
 *
 * Deferred MCP startup means the first frame renders with "connecting"
 * statuses, so this polls fast until every server has settled, then stops.
 * The settle deadline keeps a hung server from polling forever.
 *
 * Returns `undefined` when no status source is configured, which the status bar
 * renders as "no MCP segment".
 */
export function useMcpStatus(mcpStatuses?: () => readonly McpServerStatus[]): string | undefined {
  const [status, setStatus] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!mcpStatuses) return;
    const refresh = (): void => {
      try {
        setStatus(formatMcpStatus(mcpStatuses()));
      } catch {
        setStatus(undefined);
      }
    };
    refresh();
    // Faster cadence while any server is still connecting: with deferred MCP
    // startup the status bar flips from "connecting" to ready/error soon after
    // the first frame, and a 5s wait feels broken for that transition.
    const timer = setInterval(() => {
      refresh();
      const stillConnecting = mcpStatuses().some(
        (entry) => entry.state === "connecting" || entry.state === "reconnecting",
      );
      if (!stillConnecting) clearInterval(timer);
    }, CONNECTING_POLL_MS);
    const settleTimer = setTimeout(() => clearInterval(timer), SETTLE_DEADLINE_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(settleTimer);
    };
  }, [mcpStatuses]);

  return status;
}
