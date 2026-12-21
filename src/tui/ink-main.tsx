#!/usr/bin/env node
// `.env` must be loaded before anything reads `process.env` at module scope
// (the layout resolver and the early input capture both do). See the module.
import "./env-bootstrap.ts";
// Must stay the first *stdin* import: evaluating it grabs stdin raw and issues
// the DSR cursor query before the rest of the module graph (ink, React, App,
// MCP, tools) is parsed, so the shell-echo window closes and the terminal round
// trip overlaps that load instead of delaying the first frame.
import { takeEarlyInputCapture } from "./early-stdin.ts";
import { takeEarlyCursorProbe } from "./early-cursor-probe.ts";
import { stashEarlyInput } from "./early-input.ts";
import { render } from "ink";
import path from "node:path";
import { App } from "./App.tsx";
import { createAllTools, createTools, createBgTaskSuite, createBgTaskTools } from "../tools/index.ts";
import { BgTaskManager, stableBgTaskInstanceId } from "../bg-tasks/manager.js";
import { createSandboxRunner } from "../sandbox/index.ts";
import { createMcpRuntimeFromEnv } from "../mcp/runtime.ts";
import { createMcpApprovalGate, mcpAllowlistFromEnv, mcpAutoApproveFromEnv } from "../mcp/approval.ts";
import { createCodebaseRuntimeFromEnv } from "../codebase/runtime.ts";
import { runExitCleanup } from "./exit-cleanup.ts";
import { createIncrementalStdoutHandle } from "./incremental-renderer.ts";
import { createTerminalStdin } from "./terminal-stdin.ts";
import {
  enableBracketedPaste,
  enterAlternateScreen,
  installTerminalRestoreGuards,
  restoreTerminal,
} from "./terminal-restore.ts";
import { resolveTuiLayout } from "./layout-mode.ts";
import { queryCursorRow, resolveCursorProbeTimeoutFromEnv } from "./cursor-probe.ts";
import { initTheme } from "./theme.ts";
import { bootProbe } from "./boot-trace.ts";
import {
  installRenderStatsReporting,
  resolveEventLoopLagThresholdFromEnv,
  resolveSlowFrameThresholdFromEnv,
  setEventLoopLagThreshold,
  setSlowFrameThreshold,
  startEventLoopLagMonitor,
} from "./perf-monitor.ts";
import { getStartupSessionRequest } from "./session-serialization.ts";
import { loadTuiSystemPromptContext } from "./system-prompt.ts";
import { RELAUNCH_EXIT_CODE } from "./relaunch-constants.ts";
import { openInspectorForStartup, stripInspectArgs } from "./inspect.ts";
import { createTuiLogCapture } from "./log-capture.ts";
import { createAppendFileMirror } from "./log-mirror.ts";
import { getDataRoot } from "../session-store.ts";

const cwd = process.cwd();

/**
 * Hard ceiling for asynchronous teardown after the UI has exited. The screen
 * is already restored by then; this only prevents a stuck MCP/sandbox child
 * from leaving the shell waiting. Override with
 * `MINI_AGENT_EXIT_CLEANUP_TIMEOUT_MS` (0 disables the cap).
 */
function resolveExitCleanupTimeoutMs(): number {
  const raw = process.env.MINI_AGENT_EXIT_CLEANUP_TIMEOUT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 3_000;
  return Number(raw);
}

/**
 * Observe the deferred MCP handshake result for the in-app failure notice.
 *
 * The notice resolves only when a required server failed (optional failures
 * stay visible through `mcpStatuses()`), and only after `whenReady()` has
 * settled so the first frame is always painted before the failure path runs.
 */
function createMcpFailureNotice(
  mcpRuntimePromise: Promise<Awaited<ReturnType<typeof createMcpRuntimeFromEnv>>>,
): { promise: Promise<Error | undefined> } {
  const promise = mcpRuntimePromise
    .then((runtime) => runtime.whenReady().then(() => undefined))
    .catch((error) => (error instanceof Error ? error : new Error(String(error))));
  return { promise };
}

// Layout selection: `document` (default) streams finished transcript rows into
// the terminal's native scrollback; `inline` does the same at message
// granularity; `alternate` keeps everything in the alternate screen buffer.
// `resolveTuiLayout` also reports when a terminal without usable scrollback
// forced the alternate layout, so the session can explain the switch instead of
// silently changing the UI.
const resolvedLayout = resolveTuiLayout();
const layoutMode = resolvedLayout.mode;

// Slow-frame threshold + optional at-exit render report (MINI_AGENT_RENDER_STATS).
setSlowFrameThreshold(resolveSlowFrameThresholdFromEnv());
setEventLoopLagThreshold(resolveEventLoopLagThresholdFromEnv());
const disposeRenderStatsReport = installRenderStatsReporting();
// Event-loop lag is the signal that precedes the macOS "window not
// responding" watchdog. Sampling is cheap and unref'd, so it never keeps the
// process alive; the at-exit report prints the worst stall.
const eventLoopLagMirror = createAppendFileMirror(path.join(getDataRoot(), "logs", "tui-event-loop.log"));
const disposeEventLoopLagMonitor = startEventLoopLagMonitor(
  250,
  resolveEventLoopLagThresholdFromEnv(),
  (lagMs) => {
    // Kept in its own rotating file so a hang that ends in a force-kill still
    // leaves a durable timestamp of the stall.
    eventLoopLagMirror(`${new Date().toISOString()} [event-loop] ${lagMs.toFixed(0)}ms`);
  },
);

function bootTrace(step: string): void {
  bootProbe(step, ` rows=${process.stdout.rows} cols=${process.stdout.columns}`);
}

// Parse command line arguments. Debugger flags are owned by `main()`; the
// session parser must never see them, so it gets the stripped list.
const rawArgs = process.argv.slice(2);
const startupSessionRequest = getStartupSessionRequest(stripInspectArgs(rawArgs));

async function runMain(): Promise<void> {
  bootTrace("runMain-enter");
  // Guard: only the interactive terminal entry may run main().
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("mini-agent TUI requires an interactive terminal\n");
    process.exit(1);
  }

  bootTrace("stdin-guard-done");
  // The early capture (imported first) owns raw stdin and the DSR query from
  // module evaluation when it is active; settling it yields the buffered early
  // keystrokes plus the cursor row. When it declined (no TTY, test runner,
  // alternate layout, or opt-out) fall back to the standalone early probe, and
  // start one here only when that also declined — keeping the query before
  // render(), as required (a DSR callback racing the first paint delays the
  // frame by seconds; see docs/tui-development-guide.md).
  const earlyCapture = takeEarlyInputCapture();
  const cursorProbePromise: Promise<import("./cursor-probe.ts").CursorProbeResult> = earlyCapture
    ? earlyCapture.settle().then((settled) => ({ row: settled.row, leftover: settled.text }))
    : (takeEarlyCursorProbe() ?? queryCursorRow({
        stdin: process.stdin,
        stdout: process.stdout,
        layoutMode,
        timeoutMs: resolveCursorProbeTimeoutFromEnv(),
      }));
  const codebaseRuntime = createCodebaseRuntimeFromEnv();
  // Kick off every independent startup task at once so the slowest one
  // (usually the sandbox spawn) overlaps with the others instead of
  // serializing on the first-frame path. MCP is deferred further: the runtime
  // object exists immediately (empty snapshot, "connecting" statuses) and its
  // handshakes run in parallel behind the first frame, so a slow or cold-start
  // server (uvx downloading packages, remote HTTP, 30s+ timeouts) can never
  // hold the UI hostage. A required-server failure surfaces as an in-app
  // notice after the first frame instead of a black-screen abort.
  const mcpRuntimePromise = createMcpRuntimeFromEnv(cwd, { deferConnect: true }).catch((error) => {
    // Config parse errors still abort startup (nothing to defer), with the
    // original cleanup semantics.
    void codebaseRuntime.close();
    throw error;
  });
  const mcpFailureNotice = createMcpFailureNotice(mcpRuntimePromise);
  const sandboxEnabled = process.env.MINI_AGENT_SANDBOX !== "0" && process.env.MINI_AGENT_SANDBOX !== "false";
  const sandboxRunnerPromise: Promise<Awaited<ReturnType<typeof createSandboxRunner>> | undefined> =
    sandboxEnabled
      ? (async (): Promise<Awaited<ReturnType<typeof createSandboxRunner>> | undefined> => {
          try {
            const runner = await createSandboxRunner({
              enabled: true,
              type: (process.env.MINI_AGENT_SANDBOX_TYPE as "auto" | "docker" | "node" | "none" | undefined) ?? "auto",
              dockerImage: process.env.MINI_AGENT_SANDBOX_IMAGE,
              allowNetwork: process.env.MINI_AGENT_SANDBOX_NETWORK === "true",
              cpuLimit: process.env.MINI_AGENT_SANDBOX_CPUS ? parseFloat(process.env.MINI_AGENT_SANDBOX_CPUS) : undefined,
              memoryLimit: process.env.MINI_AGENT_SANDBOX_MEMORY,
              timeout: process.env.MINI_AGENT_SANDBOX_TIMEOUT ? parseInt(process.env.MINI_AGENT_SANDBOX_TIMEOUT, 10) : undefined,
            });
            console.error(`[sandbox] initialized type=${runner.type}`);
            return runner;
          } catch (error) {
            console.error(`[sandbox] failed to initialize: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          }
        })()
      : Promise.resolve(undefined);
  const bgEnabled = process.env.MINI_AGENT_BG_TASKS !== "0" && process.env.MINI_AGENT_BG_TASKS !== "false";
  const bgSuitePromise = bgEnabled
    ? createBgTaskSuite(cwd).catch((bgError: unknown) => {
        console.error(`[bg-tasks] failed to initialize: ${bgError instanceof Error ? bgError.message : String(bgError)}\n`);
        return null;
      })
    : Promise.resolve(null);
  const systemPromptPromise = loadTuiSystemPromptContext(cwd);

  const mcpRuntime = await mcpRuntimePromise;
  const mcpApproval = createMcpApprovalGate({
    allow: mcpAutoApproveFromEnv(),
    allowlist: mcpAllowlistFromEnv(),
    approvalHint: "Set MINI_AGENT_MCP_AUTO_APPROVE=1 or MINI_AGENT_MCP_ALLOW=server[/tool].",
  });
  const sandboxRunner = await sandboxRunnerPromise;
  const bgSuite = await bgSuitePromise;
  // Handshakes are already running (deferConnect); the frame below renders
  // with "connecting" statuses while they settle in the background.
  void mcpRuntime.whenReady();

  // Assigned at the alternate-screen entry so the guards only exist while the
  // alternate buffer is actually in use.
  let disposeTerminalGuards: () => void = () => undefined;
  // Stop the renderer before the terminal restore writes the shell state back.
  let disposeIncrementalRenderer: () => void = () => undefined;
  // Divert agent-core diagnostics away from the shared pty for the lifetime of
  // the UI: captured lines become in-app notices, so a background agent's
  // `console.error` cannot paint over the session that owns the screen.
  // `MINI_AGENT_TUI_LOG_CAPTURE=0` opts out (debugging a hang before the first
  // frame is easier when stderr still reaches the terminal).
  const logCapture = createTuiLogCapture({
    mirror: createAppendFileMirror(path.join(getDataRoot(), "logs", "tui-diagnostics.log")),
  });
  const logCaptureEnabled = process.env.MINI_AGENT_TUI_LOG_CAPTURE !== "0"
    && process.env.MINI_AGENT_TUI_LOG_CAPTURE !== "false";
  let restoreLogCapture: () => void = () => undefined;
  try {
    let bgTaskDispose: (() => void) | undefined;
    const bgToolsByCwd = new Map<string, import("../tools/types.ts").Tool[]>();
    const bgManagersByCwd = new Map<string, BgTaskManager>();
    const childBgManagers = new Map<string, BgTaskManager>();
    if (bgSuite) {
      bgToolsByCwd.set(path.resolve(cwd), bgSuite.tools);
      bgManagersByCwd.set(path.resolve(cwd), bgSuite.manager);
      bgTaskDispose = bgSuite.dispose;
    }
    const bgManagerForCwd = (workspaceCwd: string): BgTaskManager | undefined => {
      if (!bgEnabled) return undefined;
      const key = path.resolve(workspaceCwd);
      const existing = bgManagersByCwd.get(key);
      if (existing) return existing;
      const manager = new BgTaskManager(key, stableBgTaskInstanceId(key));
      bgManagersByCwd.set(key, manager);
      childBgManagers.set(key, manager);
      return manager;
    };
    const bgToolsForCwd = (workspaceCwd: string) => {
      const key = path.resolve(workspaceCwd);
      const existing = bgToolsByCwd.get(key);
      if (existing) return existing;
      const manager = bgManagerForCwd(workspaceCwd);
      if (!manager) return [];
      const tools = createBgTaskTools(manager);
      bgToolsByCwd.set(key, tools);
      return tools;
    };
    const agentToolsForCwd = (workspaceCwd: string) => mcpRuntime.toolProvider([
      ...createTools(workspaceCwd, {
        codebase: process.env.EXTERNAL_CODEBASE_ENABLED !== "0",
        codebaseStore: codebaseRuntime.store,
        codebaseProvider: codebaseRuntime.semanticProvider,
        sandboxRunner,
        backgroundTaskManager: bgManagerForCwd(workspaceCwd),
        mcpTools: mcpRuntime.toolProvider(),
        mcpApproval,
        modeRequest: true,
        askUser: true,
      }),
      ...bgToolsForCwd(workspaceCwd),
    ]);
    const allToolsForCwd = (workspaceCwd: string) => mcpRuntime.toolProvider([
      ...createAllTools(workspaceCwd, { sandboxRunner, backgroundTaskManager: bgManagerForCwd(workspaceCwd) }),
      ...bgToolsForCwd(workspaceCwd),
    ]);
    bootTrace("after-mcp-sandbox-bg");
    const systemPromptContext = await systemPromptPromise;
    bootTrace("after-system-prompt");
    // Alternate screen + mouse tracking only apply to the alternate layout.
    // Inline mode keeps mouse tracking off so the wheel scrolls the terminal's
    // native scrollback (where the sealed transcript lives).
    //
    // Teardown has to survive paths that never reach `finally` (external
    // signals, crashes), so the guards are installed with the entry. They only
    // restore the terminal; the disposer below still owns the normal path so
    // the listeners do not outlive the UI.
    if (layoutMode === "alternate") {
      disposeTerminalGuards = installTerminalRestoreGuards(process.stdout, { alternate: true });
      enterAlternateScreen(process.stdout);
    } else {
      // Flow layouts stay in the main screen but still need paste delimiters:
      // a multi-line paste must arrive as one draft, not one Enter per line.
      enableBracketedPaste(process.stdout);
    }
    // Install after the screen mode is settled and before React mounts: startup
    // diagnostics (sandbox/MCP notices) then reach the UI instead of the pty.
    if (logCaptureEnabled) restoreLogCapture = logCapture.installStderrCapture();
    const { facade: incrementalStdout, renderer: incrementalRenderer } =
      createIncrementalStdoutHandle(process.stdout, { mode: layoutMode });
    disposeIncrementalRenderer = () => incrementalRenderer.dispose();
    // Flow layouts: anchor the first frame at the prompt's actual row so the
    // screen between prompt and bottom is not left as dead space. The capture
    // (or the probe, when the capture declined) owns stdin until it restores
    // its flowing/raw state; its leftover holds any keys seen while booting.
    const cursorProbe = await cursorProbePromise;
    // Take the capture's FINAL buffer (a fresh read after the listeners are
    // detached), not the settle() snapshot: keys typed between the settle
    // resolution and this point — the rest of startup (sandbox, MCP, system
    // prompt) — are still in textParts and would otherwise be dropped.
    const earlySettle = earlyCapture?.handoff();
    if (cursorProbe.row === undefined && earlySettle?.row !== undefined) {
      cursorProbe.row = earlySettle.row;
    }
    if (cursorProbe.row !== undefined) incrementalRenderer.setInitialAnchor(cursorProbe.row);
    bootTrace("after-cursor-probe");
    // Frame stdin before Ink: concatenated/split mouse reports must reach
    // useInput as atomic reads instead of leaking into the prompt as text.
    // Creating the adapter after the probe keeps DSR bytes out of useInput.
    const terminalStdin = createTerminalStdin(process.stdin);
    // Seed clean early-typed text into the prompt box instead of replaying it
    // through the key parser in one burst (the "characters appear all at once"
    // stall). Leftovers that carry ESC sequences — arrow keys, Ctrl chords,
    // mouse reports — are not plain typed text and still go through the live
    // parser so they keep their meaning; plain text is never double-typed.
    if (earlySettle?.text) cursorProbe.leftover = earlySettle.text;
    // Seed clean early-typed text into the prompt box instead of replaying it
    // through the key parser in one burst (the "characters appear all at once"
    // stall). Leftovers that carry ESC sequences — arrow keys, Ctrl chords,
    // mouse reports — are not plain typed text and still go through the live
    // parser so they keep their meaning; plain text is never double-typed.
    if (cursorProbe.leftover && !stashEarlyInput(cursorProbe.leftover)) {
      terminalStdin.write(cursorProbe.leftover);
    }
    bootTrace("before-render");
    const app = render(
      <App
        cwd={cwd}
        systemPromptContext={systemPromptContext}
        startupSessionRequest={startupSessionRequest}
        agentToolsForCwd={agentToolsForCwd}
        allToolsForCwd={allToolsForCwd}
        bgManagerForCwd={bgManagerForCwd}
        mcpStatuses={() => mcpRuntime.statuses()}
        mcpTools={() => mcpRuntime.snapshot()}
        mcpFailure={mcpFailureNotice}
        layoutMode={layoutMode}
        layoutFallback={resolvedLayout.fallback}
        writeStaticBurst={layoutMode === "inline" || layoutMode === "document" ? (text: string) => incrementalRenderer.emitStaticBurst(text) : undefined}
        // Pass the options through ({ repaint: false } from the dashboard
        // path): without it the renderer restores the outgoing session frame
        // onto the dashboard's screen, leaving the old conversation visible.
        requestClearScreen={(options) => incrementalRenderer.clearScreen(options)}
        setPinnedRows={(rows: number) => incrementalRenderer.setPinnedRows(rows)}
        logCapture={logCapture}
      />,
      { stdout: incrementalStdout, stdin: terminalStdin },
    );
    bootTrace("after-render-call");
    // The App subscribes to `mcpFailure` itself: a required-server failure
    // surfaces as an in-app notice and exits the Ink app after the first
    // frame; optional failures stay visible through `mcpStatuses()`.
    void mcpFailureNotice.promise.then((failure) => {
      if (!failure) return;
      process.exitCode = 1;
    }).catch(() => undefined);
    await app.waitUntilExit();
    terminalStdin.dispose();
    bgTaskDispose?.();
    for (const manager of childBgManagers.values()) manager.dispose();
  } finally {
    // Restore stderr before the terminal so a late teardown diagnostic still
    // reaches the user's shell rather than a disposed capture buffer.
    restoreLogCapture();
    // Restore first, then drop the guards: a signal arriving in between is
    // still covered by the (idempotent) guard path.
    disposeIncrementalRenderer();
    restoreTerminal(process.stdout, {
      alternate: layoutMode === "alternate",
      bracketedPaste: true,
    });
    disposeTerminalGuards();
    disposeEventLoopLagMonitor();
    disposeRenderStatsReport();
    await runExitCleanup(
      [
        { name: "mcp", run: () => mcpRuntime.close() },
        { name: "codebase", run: () => codebaseRuntime.close() },
        { name: "sandbox", run: () => sandboxRunner?.cleanup() ?? Promise.resolve() },
      ],
      {
        timeoutMs: resolveExitCleanupTimeoutMs(),
        // The restore above already ran; repeat it defensively because the
        // timeout path exits without unwinding the rest of the event loop.
        beforeForceExit: () => restoreTerminal(process.stdout, {
          alternate: layoutMode === "alternate",
          bracketedPaste: true,
        }),
        onTimeout: (pending, timeoutMs) => {
          process.stderr.write(
            `Exit cleanup timed out after ${timeoutMs}ms (pending: ${pending.join(", ")}); forcing exit.\n`,
          );
        },
        exit: (code) => process.exit(code),
      },
    );
  }
}

/**
 * Run the TUI entry point. Exported so the process supervisor can invoke it
 * directly when running as the child process (MINI_AGENT_CHILD=1).
 */
export async function main(): Promise<void> {
  // Debugger flags are handled first so `--inspect-brk` pauses on real work.
  // The helper reports to stderr and swallows failures, so a broken port never
  // keeps the user out of the TUI.
  await openInspectorForStartup(rawArgs);
  initTheme(); // MINI_AGENT_THEME / persisted selection before the first frame
  await runMain();
}

export { RELAUNCH_EXIT_CODE };

export default main;

// Run the TUI when invoked directly as a script (node / tsx / bundle entry).
// When imported by the process supervisor, process.argv[1] is the supervisor
// path, so this guard does not fire — the supervisor calls main() explicitly.
if (
  process.argv[1] &&
  (process.argv[1].endsWith("ink-main.tsx") || process.argv[1].endsWith("tui.js"))
) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
