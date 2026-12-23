// TUI root container.
//
// Owns the multi-agent list: one mounted `AgentSessionApp` per conversation
// (the visible one plus any background agents), the agent dashboard overlay,
// and per-agent worktree isolation. Single-conversation behavior lives in
// `AgentSessionApp.tsx`.
//
// `App` is exported from this module because the entry point and the tests
// import it from here.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { randomUUID } from "node:crypto";
import { AgentDashboard, type DashboardAgent } from "./components/AgentDashboard.tsx";
import { AgentSessionApp } from "./AgentSessionApp.tsx";
import { useTerminalSize } from "./hooks/useTerminalSize.ts";
import { getTuiViewportHeight } from "./layout.ts";
import { DEFAULT_TUI_LAYOUT_MODE } from "./layout-mode.ts";
import { bootProbe } from "./boot-trace.ts";
import { GitWorkflow } from "../git/workflow.ts";
import { startupSessionCwd } from "./session-workspace.ts";
import type { AppProps, DashboardAgentSnapshot } from "./session/props.ts";
import { useDiagnosticsNotices } from "./features/diagnostics/index.ts";
import { isNoticeUndeliverable } from "./features/diagnostics/routing.ts";

type ManagedAgent = DashboardAgent & {
  initialSessionId: string;
  initialPrompt?: string;
  cwd?: string;
  launching?: boolean;
};

export function App(props: AppProps): React.ReactElement {
  bootProbe("root-render");
  const projectCwd = props.projectCwd ?? props.cwd;
  const terminalSize = useTerminalSize();
  const initialAgentIdRef = useRef<string | undefined>(undefined);
  if (!initialAgentIdRef.current) initialAgentIdRef.current = randomUUID();
  const initialAgentId = initialAgentIdRef.current;
  const initialSessionId = props.startupSessionRequest?.sessionId
    ?? process.env.MINI_AGENT_SESSION_ID
    ?? initialAgentId;
  const shouldResolveStartupCwd = Boolean(props.startupSessionRequest
    && (props.startupSessionRequest.resume || props.startupSessionRequest.continueSession || props.startupSessionRequest.fork));
  const [agents, setAgents] = useState<ManagedAgent[]>(() => [{
    id: initialAgentId,
    initialSessionId,
    name: "Main agent",
    task: "No request submitted",
    status: shouldResolveStartupCwd ? "Preparing" : "Idle",
    activity: shouldResolveStartupCwd ? "Restoring workspace" : "Ready",
    active: false,
    failed: false,
    cwd: shouldResolveStartupCwd ? undefined : props.cwd,
    workspace: shouldResolveStartupCwd ? undefined : props.cwd,
    launching: shouldResolveStartupCwd,
  }]);
  const [activeAgentId, setActiveAgentId] = useState(initialAgentId);
  const [dashboardOpen, setDashboardOpen] = useState(false);
  // Screen generation: bumped whenever the root clears the shared terminal so
  // the newly visible session knows the rows on screen are not its own and
  // reprints its newest window. Without it, switching sessions in the flow
  // layouts leaves the previous conversation visible above the new one.
  const [screenEpoch, setScreenEpoch] = useState(0);
  const [worktreeIsolation, setWorktreeIsolation] = useState(props.worktreeIsolation ?? true);
  const nextAgentNumberRef = useRef(2);
  // Stderr diagnostics from the agent core land here instead of the shared
  // pty. The hook buffers bursts and holds them while the dashboard owns the
  // screen, so a background agent's log line can never paint over it.
  const diagnostics = useDiagnosticsNotices({
    ...(props.logCapture ? { capture: props.logCapture } : {}),
    agentId: activeAgentId,
    paused: dashboardOpen,
  });
  const logNotice = diagnostics.notice;
  // `isNoticeUndeliverable` wants ids only; deriving them once keeps the
  // routing effect from re-running on every unrelated agent snapshot update.
  const agentIds = useMemo(() => agents.map((agent) => agent.id), [agents]);
  // Drop notices that can never reach their owning session (see routing.ts).
  useEffect(() => {
    if (!logNotice) return;
    if (isNoticeUndeliverable({
      noticeAgentId: logNotice.agentId,
      knownAgentIds: agentIds,
      activeAgentId,
      dashboardOpen,
    })) {
      diagnostics.handled(logNotice.seq);
    }
  }, [agentIds, activeAgentId, dashboardOpen, diagnostics, logNotice]);

  useEffect(() => {
    const request = props.startupSessionRequest;
    if (!request || !shouldResolveStartupCwd) return;
    let cancelled = false;
    void startupSessionCwd(projectCwd, request).then((cwd) => {
      if (cancelled) return;
      setAgents((current) => current.map((agent) => agent.id === initialAgentId
        ? { ...agent, cwd, workspace: cwd, launching: false, status: "Idle", activity: "Ready" }
        : agent));
    }).catch(() => {
      if (cancelled) return;
      setAgents((current) => current.map((agent) => agent.id === initialAgentId
        ? { ...agent, cwd: props.cwd, workspace: props.cwd, launching: false, status: "Idle", activity: "Ready" }
        : agent));
    });
    return () => { cancelled = true; };
  }, [initialAgentId, projectCwd, props.cwd, props.startupSessionRequest, shouldResolveStartupCwd]);

  const updateAgentSnapshot = useCallback((snapshot: DashboardAgentSnapshot) => {
    setAgents((current) => current.map((agent) => agent.id === snapshot.id
      ? { ...agent, ...snapshot }
      : agent));
  }, []);
  const updateAgentWorkspace = useCallback((agentId: string, cwd: string, branch?: string) => {
    setAgents((current) => current.map((agent) => agent.id === agentId
      ? { ...agent, cwd, workspace: cwd, branch, launching: false }
      : agent));
  }, []);
  // Flow layouts (document / inline) paint the session as a bottom-anchored
  // frame on the terminal's main screen, so a full-viewport dashboard panel
  // cannot reach the session content above the frame — opening it would
  // leave the two "displayed together". Clear the visible screen (the Ctrl+L
  // path: keeps native scrollback, re-anchors the frame) around the
  // dashboard so it takes the screen cleanly. Alternate layout runs the
  // whole UI in the alternate screen buffer and needs no clear.
  //
  // `repaint: false` matters: the outgoing session's frame must NOT be
  // restored onto the screen the dashboard is about to own, or the previous
  // conversation stays visible around/behind the dashboard (the "no separate
  // window" report). Each epoch bump also tells the session that owns the next
  // screen to reprint its own rows, so switching sessions never shows the
  // previous one's transcript.
  const flowLayout = (props.layoutMode ?? DEFAULT_TUI_LAYOUT_MODE) !== "alternate";
  const clearForScreenChange = useCallback(() => {
    if (!flowLayout) return;
    props.requestClearScreen?.({ repaint: false });
    setScreenEpoch((epoch) => epoch + 1);
  }, [flowLayout, props.requestClearScreen]);
  const openDashboard = useCallback(() => {
    clearForScreenChange();
    setDashboardOpen(true);
  }, [clearForScreenChange]);
  const closeDashboard = useCallback(() => {
    clearForScreenChange();
    setDashboardOpen(false);
  }, [clearForScreenChange]);

  /** Attach a dispatched agent and leave the dashboard, if requested. */
  const attachAgent = useCallback((id: string, attach: boolean) => {
    if (!attach) return;
    setActiveAgentId(id);
    closeDashboard();
  }, [closeDashboard]);

  const dispatchAgent = useCallback((prompt: string, attach: boolean) => {
    const id = randomUUID();
    const agentNumber = nextAgentNumberRef.current++;
    const isolate = worktreeIsolation;
    setAgents((current) => [{
      id,
      initialSessionId: id,
      initialPrompt: prompt,
      name: `Agent ${agentNumber}`,
      task: prompt,
      status: isolate ? "Preparing" : "Working",
      activity: isolate ? "Creating isolated worktree" : "Starting",
      active: !isolate,
      failed: false,
      startedAt: Date.now(),
      cwd: isolate ? undefined : props.cwd,
      workspace: isolate ? undefined : props.cwd,
      launching: isolate,
    }, ...current]);

    if (!isolate) {
      attachAgent(id, attach);
      return;
    }

    void new GitWorkflow(projectCwd).createIsolatedBranch(`agent-${agentNumber}-${id.slice(0, 8)}`).then((isolated) => {
      setAgents((current) => current.map((agent) => agent.id === id
        ? {
          ...agent,
          cwd: isolated.path,
          workspace: isolated.path,
          branch: isolated.branch,
          launching: false,
          status: "Working",
          activity: "Starting",
          active: true,
        }
        : agent));
      attachAgent(id, attach);
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      setAgents((current) => current.map((agent) => agent.id === id
        ? {
          ...agent,
          launching: false,
          status: "Failed",
          activity: "Worktree setup failed",
          active: false,
          failed: true,
          setupError: message,
        }
        : agent));
    });
  }, [attachAgent, projectCwd, props.cwd, worktreeIsolation]);

  const openAgent = useCallback((id: string) => {
    const agent = agents.find((candidate) => candidate.id === id);
    if (!agent?.cwd) return;
    // Switching sessions in a flow layout reuses the same screen. Attaching
    // first and closing the dashboard second is what makes the NEW session the
    // one that owns the cleared screen (closeDashboard bumps the epoch), so it
    // prints its own rows instead of leaving the previous conversation visible.
    setActiveAgentId(id);
    closeDashboard();
  }, [agents, closeDashboard]);
  const toggleWorktreeIsolation = useCallback(() => {
    setWorktreeIsolation((current) => !current);
  }, []);

  return (
    <>
      {agents.filter((agent) => Boolean(agent.cwd) && !agent.launching).map((agent) => (
        <AgentSessionApp
          key={agent.id}
          {...props}
          cwd={agent.cwd!}
          projectCwd={projectCwd}
          startupSessionRequest={agent.id === initialAgentId ? props.startupSessionRequest : undefined}
          agentId={agent.id}
          initialSessionId={agent.initialSessionId}
          initialPrompt={agent.initialPrompt}
          active={activeAgentId === agent.id && !dashboardOpen}
          dashboardOpen={dashboardOpen}
          screenEpoch={screenEpoch}
          sessionLabel={agent.name}
          onOpenDashboard={openDashboard}
          onCloseDashboard={closeDashboard}
          onSnapshot={updateAgentSnapshot}
          onWorkspaceChange={updateAgentWorkspace}
          {...(logNotice && logNotice.agentId === agent.id ? { logNotice, onLogNoticeHandled: diagnostics.handled } : {})}
        />
      ))}
      {dashboardOpen && (
        <AgentDashboard
          agents={agents}
          activeAgentId={activeAgentId}
          width={terminalSize.columns}
          height={getTuiViewportHeight(terminalSize.rows)}
          onClose={closeDashboard}
          onDispatch={dispatchAgent}
          onOpenAgent={openAgent}
          worktreeIsolation={worktreeIsolation}
          onToggleWorktreeIsolation={toggleWorktreeIsolation}
        />
      )}
    </>
  );
}
// 