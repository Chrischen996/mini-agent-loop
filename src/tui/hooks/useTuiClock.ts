import { useEffect, useState } from "react";
import { peekTuiClock, subscribeTuiClock } from "../tui-clock.ts";

/**
 * Subscribe a component to the shared TUI clock at `intervalMs` cadence.
 *
 * All subscribers at the same cadence share one timer, so a spinner row, the
 * todo panel and the goal line no longer wake the event loop independently.
 * `enabled=false` detaches the component so idle UI does not tick at all.
 */
export function useTuiClock(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(() => peekTuiClock(intervalMs));

  useEffect(() => {
    if (!enabled) return;
    setNow(peekTuiClock(intervalMs));
    return subscribeTuiClock(intervalMs, () => setNow(peekTuiClock(intervalMs)));
  }, [enabled, intervalMs]);

  return now;
}
