// Routing rules for diagnostics notices.
//
// A notice is addressed to the session that owned the screen when its log
// lines arrived. Two cases must not block the queue: the target no longer
// exists, or the user switched sessions while the dashboard was open so the
// target will never become the visible session again. Never re-address the
// notice to another agent — a diagnostics row must not be misattributed.
//
// A launching target is KEPT: it becomes renderable once its workspace
// resolves and will consume the notice then.

export type NoticeRoutingInput = {
  noticeAgentId: string;
  /** Every mounted agent id, including ones still launching. */
  knownAgentIds: readonly string[];
  activeAgentId: string;
  dashboardOpen: boolean;
};

/** Whether the notice can never be delivered and must be dropped. */
export function isNoticeUndeliverable(input: NoticeRoutingInput): boolean {
  const { noticeAgentId, knownAgentIds, activeAgentId, dashboardOpen } = input;
  if (!knownAgentIds.includes(noticeAgentId)) return true;
  return !dashboardOpen && noticeAgentId !== activeAgentId;
}
