/**
 * Render-loop observability for the terminal UI.
 *
 * The renderer reports every frame paint here; the monitor keeps slow-frame
 * counters (the Gemini CLI-style >200ms sentinel) plus a flicker detector that
 * flags physical rows repainted suspiciously often inside a one-second window
 * — the signature of layout thrash or diff regressions. Stats are cheap to
 * collect and stay in memory until queried or reported.
 */

export type RenderStats = {
  /** Total frames processed by the renderer. */
  frames: number;
  /** Total physical rows painted across all frames. */
  paintedRows: number;
  /** Frames whose paint took longer than the slow-frame threshold. */
  slowFrames: number;
  /** Duration of the slowest frame seen (ms). */
  maxFrameMs: number;
  /** Duration of the most recent frame (ms). */
  lastFrameMs: number;
  /** Sum of all frame durations — basis for averages. */
  totalFrameMs: number;
  /** How many distinct (row, window) pairs tripped the flicker threshold. */
  flickerSuspects: number;
  /** Duration of the most recent slow frame, when one has been seen. */
  lastSlowFrameMs?: number;
  /** Longest event-loop delay observed by the lag probe (ms). */
  maxEventLoopLagMs: number;
  /** Event-loop probes that exceeded the lag threshold. */
  lagSamples: number;
};

const DEFAULT_SLOW_FRAME_MS = 200;
const DEFAULT_EVENT_LOOP_LAG_MS = 100;
const FLICKER_WINDOW_MS = 1000;
/** Repaints of one physical row inside a window before it counts as flicker. */
const FLICKER_REPAINT_THRESHOLD = 12;

type FlickerWindow = { startedAt: number; counts: Map<number, number> };

const stats: RenderStats = {
  frames: 0,
  paintedRows: 0,
  slowFrames: 0,
  maxFrameMs: 0,
  lastFrameMs: 0,
  totalFrameMs: 0,
  flickerSuspects: 0,
  maxEventLoopLagMs: 0,
  lagSamples: 0,
};

let slowFrameThresholdMs = DEFAULT_SLOW_FRAME_MS;
let eventLoopLagThresholdMs = DEFAULT_EVENT_LOOP_LAG_MS;
let flickerWindow: FlickerWindow = { startedAt: 0, counts: new Map() };

/** Override the slow-frame threshold (env `MINI_AGENT_SLOW_FRAME_MS`). */
export function setSlowFrameThreshold(ms: number): void {
  slowFrameThresholdMs = Math.max(1, ms);
}

/** Override the event-loop lag threshold (env `MINI_AGENT_EVENT_LOOP_LAG_MS`). */
export function setEventLoopLagThreshold(ms: number): void {
  eventLoopLagThresholdMs = Math.max(1, ms);
}

export function getSlowFrameThreshold(): number {
  return slowFrameThresholdMs;
}

export function resolveSlowFrameThresholdFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number.parseFloat(env["MINI_AGENT_SLOW_FRAME_MS"] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SLOW_FRAME_MS;
}

export function resolveEventLoopLagThresholdFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number.parseFloat(env["MINI_AGENT_EVENT_LOOP_LAG_MS"] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EVENT_LOOP_LAG_MS;
}

/**
 * Record one event-loop delay sample.
 *
 * A blocked main thread is the direct cause of the macOS "window not
 * responding" watchdog, and it is invisible to frame timings: when the loop is
 * stuck, no frame is recorded at all. Sampling the delay between timer
 * callbacks turns that silence into a number.
 */
export function recordEventLoopLag(lagMs: number): void {
  if (!Number.isFinite(lagMs) || lagMs < 0) return;
  if (lagMs > stats.maxEventLoopLagMs) stats.maxEventLoopLagMs = lagMs;
  if (lagMs > eventLoopLagThresholdMs) stats.lagSamples += 1;
}

/**
 * Start a lightweight event-loop lag probe. Returns a disposer.
 *
 * `setInterval` drift is measured against `performance.now()`; a delay over
 * the threshold means synchronous work held the thread past the budget.
 */
export function startEventLoopLagMonitor(
  intervalMs = 250,
  thresholdMs = eventLoopLagThresholdMs,
  onLag?: (lagMs: number) => void,
): () => void {
  let expected = performance.now() + intervalMs;
  let lastReportAt = Number.NEGATIVE_INFINITY;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - expected;
    expected = now + intervalMs;
    recordEventLoopLag(Math.max(0, lag));
    // Rate-limit the durable warning: writing a diagnostic during a stall
    // must not itself become a second stall.
    if (lag > thresholdMs && now - lastReportAt >= 5_000) {
      lastReportAt = now;
      onLag?.(lag);
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Record one frame paint. `nowMs` is injectable for deterministic tests. */
export function recordFramePaint(durationMs: number, paintedRows: number, nowMs = Date.now()): void {
  stats.frames += 1;
  stats.paintedRows += paintedRows;
  stats.lastFrameMs = durationMs;
  stats.totalFrameMs += durationMs;
  if (durationMs > stats.maxFrameMs) stats.maxFrameMs = durationMs;
  if (durationMs > slowFrameThresholdMs) {
    stats.slowFrames += 1;
    stats.lastSlowFrameMs = durationMs;
  }
  rotateFlickerWindow(nowMs);
}

/**
 * Record a repaint of one physical row. Windows rotate lazily on each record
 * or frame so idle sessions never hold stale counters.
 */
export function recordRowRepaint(row: number, nowMs = Date.now()): void {
  rotateFlickerWindow(nowMs);
  flickerWindow.counts.set(row, (flickerWindow.counts.get(row) ?? 0) + 1);
}

function rotateFlickerWindow(nowMs: number): void {
  if (flickerWindow.startedAt !== 0 && nowMs - flickerWindow.startedAt < FLICKER_WINDOW_MS) return;
  for (const count of flickerWindow.counts.values()) {
    if (count >= FLICKER_REPAINT_THRESHOLD) stats.flickerSuspects += 1;
  }
  flickerWindow = { startedAt: nowMs, counts: new Map() };
}

export function getRenderStats(): RenderStats {
  return { ...stats, lastSlowFrameMs: stats.lastSlowFrameMs };
}

export function resetRenderStats(): void {
  stats.frames = 0;
  stats.paintedRows = 0;
  stats.slowFrames = 0;
  stats.maxFrameMs = 0;
  stats.lastFrameMs = 0;
  stats.totalFrameMs = 0;
  stats.flickerSuspects = 0;
  stats.lastSlowFrameMs = undefined;
  stats.maxEventLoopLagMs = 0;
  stats.lagSamples = 0;
  flickerWindow = { startedAt: 0, counts: new Map() };
}

/** One-line human summary for diagnostics and exit reports. */
export function formatRenderReport(renderStats: RenderStats = getRenderStats()): string {
  const avg = renderStats.frames > 0 ? renderStats.totalFrameMs / renderStats.frames : 0;
  return [
    `frames=${renderStats.frames}`,
    `avg=${avg.toFixed(1)}ms`,
    `max=${renderStats.maxFrameMs.toFixed(1)}ms`,
    `slow(>${slowFrameThresholdMs}ms)=${renderStats.slowFrames}`,
    `loopLag(>${eventLoopLagThresholdMs}ms)=${renderStats.lagSamples}`,
    `maxLoopLag=${renderStats.maxEventLoopLagMs.toFixed(1)}ms`,
    `rows=${renderStats.paintedRows}`,
    `flicker=${renderStats.flickerSuspects}`,
  ].join(" ");
}

/**
 * Install an at-exit summary on stderr when `MINI_AGENT_RENDER_STATS` is
 * enabled. Returns a disposer for tests and supervised relaunches.
 */
export function installRenderStatsReporting(
  env: Record<string, string | undefined> = process.env,
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): () => void {
  if (env["MINI_AGENT_RENDER_STATS"] !== "1" && env["MINI_AGENT_RENDER_STATS"] !== "true") return () => {};
  const reporter = () => write(`[render-stats] ${formatRenderReport()}`);
  process.on("exit", reporter);
  return () => process.off("exit", reporter);
}
