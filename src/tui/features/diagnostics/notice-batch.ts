// Pure batching rules for captured diagnostics.
//
// The hook owns React state and timers; everything that decides WHAT a notice
// says lives here so it can be tested without rendering the app:
// - cap a burst so a startup storm cannot flood the transcript;
// - report how many lines were dropped, per owning session;
// - group a buffer that spans a session switch into one notice per owner.
//
// Ownership is stamped when a line ARRIVES, not when it flushes: lines held
// behind the dashboard would otherwise be relabeled to whichever agent the
// user attached before closing it.

/** Keep the notice readable: older lines are summarized, not rendered. */
export const MAX_NOTICE_LINES = 20;
export const MAX_NOTICE_CHARS = 4000;

export type BufferedLogLine = {
  /** Session that owned the screen when the line arrived. */
  agentId: string;
  line: string;
};

export type NoticeDraft = {
  agentId: string;
  text: string;
};

/**
 * Append a line, dropping the oldest entries past the cap.
 *
 * Returns the entries that fell out so the caller can charge each drop to its
 * own owner — a buffer spanning a switch can hold two agents, and charging all
 * drops to the newest one would overstate the wrong session's count.
 */
export function appendBufferedLine(
  buffer: BufferedLogLine[],
  entry: BufferedLogLine,
  maxLines: number = MAX_NOTICE_LINES,
): BufferedLogLine[] {
  buffer.push(entry);
  if (buffer.length <= maxLines) return [];
  return buffer.splice(0, buffer.length - maxLines);
}

/** Render one owner's lines as a notice body, with omitted/truncated markers. */
export function formatNoticeText(
  lines: readonly string[],
  omitted: number,
  maxLines: number = MAX_NOTICE_LINES,
  maxChars: number = MAX_NOTICE_CHARS,
): string {
  const kept = lines.slice(-maxLines);
  const hidden = omitted + Math.max(0, lines.length - kept.length);
  let text = kept.join("\n");
  if (hidden > 0) {
    text += `\n… (${hidden} earlier ${hidden === 1 ? "line" : "lines"} omitted)`;
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}… (truncated)`;
  }
  return text;
}

/**
 * Turn a buffer into one notice draft per owning session, in capture order.
 *
 * A switch mid-buffer therefore yields two notices, each addressed to the
 * session that was visible when its lines were written.
 */
export function groupBufferedLines(
  entries: readonly BufferedLogLine[],
  droppedByAgent: ReadonlyMap<string, number> = new Map(),
): NoticeDraft[] {
  const grouped = new Map<string, string[]>();
  for (const entry of entries) {
    const lines = grouped.get(entry.agentId);
    if (lines) lines.push(entry.line);
    else grouped.set(entry.agentId, [entry.line]);
  }
  return [...grouped].map(([agentId, lines]) => ({
    agentId,
    text: formatNoticeText(lines, droppedByAgent.get(agentId) ?? 0),
  }));
}
