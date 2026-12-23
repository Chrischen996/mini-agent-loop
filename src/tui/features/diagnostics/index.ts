/**
 * Diagnostics feature: turn process-level log lines into in-app notices.
 *
 * The agent core writes `console.error` / `console.warn` diagnostics that used
 * to land on the shared pty and paint over the session that owned the screen.
 * The TUI entry installs `createTuiLogCapture()` on stderr; this feature
 * buffers those lines and hands the visible session one batched notice.
 *
 * Rules:
 * - never print while the dashboard owns the screen: lines wait in the buffer
 *   and flush when a session becomes active again;
 * - merge bursts into one notice so a startup storm cannot flood the feed;
 * - stamp the target agent id so a notice flushed for one session is never
 *   replayed into another after a switch.
 *
 * Only the hooks and the notice type are public. The batching/routing helpers
 * are internal to this folder (tests import them by file path); exporting them
 * here would invite callers to reimplement the hook's queueing around them.
 */
export {
  useDiagnosticsNotices,
  type DiagnosticsNotice,
  type DiagnosticsNotices,
} from "./useDiagnosticsNotices.ts";
export { useDiagnosticsNoticeSink, type UseDiagnosticsNoticeSinkOptions } from "./useDiagnosticsNoticeSink.ts";
