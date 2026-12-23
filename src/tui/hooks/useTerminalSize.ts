import { useStdout } from "ink";
import { useEffect, useState } from "react";

export type TerminalSize = {
  columns: number;
  rows: number;
};

/** Coalesce drag-resize events; each applied width change can re-project the
 *  whole transcript, so applying every event makes a window drag visibly
 *  freeze. */
export const TERMINAL_RESIZE_DEBOUNCE_MS = 120;

export function createResizeScheduler(
  apply: (size: TerminalSize) => void,
  delayMs = TERMINAL_RESIZE_DEBOUNCE_MS,
): { push(size: TerminalSize): void; dispose(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest: TerminalSize | null = null;
  const flush = () => {
    timer = null;
    if (!latest) return;
    const size = latest;
    latest = null;
    apply(size);
  };
  return {
    push(size) {
      latest = size;
      if (timer !== null) return;
      timer = setTimeout(flush, delayMs);
      timer.unref?.();
    },
    dispose() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      latest = null;
    },
  };
}

/**
 * Track the terminal size from Ink's stdout stream.
 *
 * Both the root `App` (dashboard layout) and the per-session view need the
 * same size, so the listener lives here instead of being duplicated in each
 * component. A missing stdout (tests, non-TTY) falls back to 80x24.
 */
export function useTerminalSize(): TerminalSize {
  const { stdout } = useStdout();
  const [terminalSize, setTerminalSize] = useState<TerminalSize>(() => ({
    columns: stdout?.columns || 80,
    rows: stdout?.rows || 24,
  }));

  useEffect(() => {
    if (!stdout) return;
    const applySize = (size: TerminalSize) => {
      setTerminalSize((current) =>
        current.columns === size.columns && current.rows === size.rows
          ? current
          : size,
      );
    };
    const readSize = (): TerminalSize => {
      const columns = stdout.columns || 80;
      const rows = stdout.rows || 24;
      return { columns, rows };
    };
    const scheduler = createResizeScheduler(applySize);
    const syncTerminalSize = () => scheduler.push(readSize());
    stdout.on("resize", syncTerminalSize);
    // Capture a size change that landed between the initial render and this
    // effect; later resize events stay debounced.
    applySize(readSize());
    return () => {
      stdout.off("resize", syncTerminalSize);
      scheduler.dispose();
    };
  }, [stdout]);

  return terminalSize;
}
