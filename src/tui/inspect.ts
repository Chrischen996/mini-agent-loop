/**
 * Parsing for the TUI's `--inspect` / `--inspect-brk` debugger flags.
 *
 * Kept separate from the Ink entrypoint so the flag semantics are unit
 * testable without booting a terminal UI.
 */

export const DEFAULT_INSPECT_PORT = 9229;
export const DEFAULT_INSPECT_HOST = "127.0.0.1";

export type InspectOptions = {
  enabled: true;
  /** True when the process should pause on the first line (`--inspect-brk`). */
  breakOnStart: boolean;
  port: number;
};

function parsePort(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid inspector port for ${flag}: ${JSON.stringify(raw)}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid inspector port for ${flag}: ${JSON.stringify(raw)}`);
  }
  return port;
}

/**
 * Returns inspector options for the first recognised inspect flag in `argv`,
 * or `null` when none is present. Only the exact flags `--inspect` and
 * `--inspect-brk` (optionally with `=<port>`) are recognised, so unrelated
 * flags such as `--inspection` are ignored.
 *
 * Throws when a recognised flag carries a malformed or out-of-range port.
 */
export function parseInspectArgs(argv: readonly string[]): InspectOptions | null {
  for (const arg of argv) {
    const match = /^--inspect(-brk)?(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const breakOnStart = match[1] === "-brk";
    const flag = breakOnStart ? "--inspect-brk" : "--inspect";
    const port = match[2] === undefined ? DEFAULT_INSPECT_PORT : parsePort(match[2], flag);
    return { enabled: true, breakOnStart, port };
  }
  return null;
}

/**
 * Remove inspect flags from `argv` while preserving every other argument and
 * its order.
 *
 * The TUI's own argument parser (`getStartupSessionRequest`) only looks for
 * session flags, so an inspect flag would currently be ignored rather than
 * misread. Stripping is still the explicit contract: debugger flags belong to
 * the entrypoint, and a future parser that validates unknown flags must not
 * start rejecting `--inspect=9229`.
 */
export function stripInspectArgs(argv: readonly string[]): string[] {
  return argv.filter((arg) => !/^--inspect(-brk)?(?:=.*)?$/.test(arg));
}

/** Injected for tests; production uses `node:inspector`. */
export type InspectorOpener = (
  port: number,
  host: string,
  breakOnStart: boolean,
) => void;

/**
 * `inspector.open()` reports a bind failure only on stderr and leaves
 * `inspector.url()` null; it does not throw. Treat a missing URL as failure so
 * the caller does not claim a debugger is listening when it is not.
 */
export function ensureInspectorBound(
  url: string | null | undefined,
  host: string,
  port: number,
): void {
  const boundPort = url ? new URL(url).port : "";
  if (!url || boundPort !== String(port)) {
    throw new Error(`inspector did not bind to ${host}:${port} (is the port already in use?)`);
  }
}

async function defaultInspectorOpener(
  port: number,
  host: string,
  breakOnStart: boolean,
): Promise<void> {
  const inspector = await import("node:inspector");
  inspector.open(port, host, breakOnStart);
  ensureInspectorBound(inspector.url(), host, port);
}

/**
 * Opens the Node inspector when an inspect flag is present. Returns the
 * resolved options so callers can log or surface the debugger endpoint.
 *
 * `openImpl` exists so tests can assert the call without binding a real
 * debugging port (which would collide under a parallel test run and, for
 * `--inspect-brk`, block until a debugger attaches).
 */
export async function openInspectorFromArgs(
  argv: readonly string[],
  host = DEFAULT_INSPECT_HOST,
  openImpl: InspectorOpener = defaultInspectorOpener,
): Promise<InspectOptions | null> {
  const options = parseInspectArgs(argv);
  if (!options) return null;
  await openImpl(options.port, host, options.breakOnStart);
  return options;
}

/** Minimal stderr contract so the startup wrapper is testable. */
export type InspectReporter = { write(chunk: string): unknown };

/**
 * Startup entry used by `ink-main`: open the inspector when asked, report the
 * endpoint (or the failure) on stderr, and never throw.
 *
 * A debugger that cannot bind is a debugging inconvenience, not a reason the
 * user cannot use the TUI, so the session still starts. The report is written
 * after `open()` returns; for `--inspect-brk` that means it appears once a
 * debugger attaches, alongside Node's own "Debugger listening on ..." line.
 */
export async function openInspectorForStartup(
  argv: readonly string[],
  options: {
    host?: string;
    stderr?: InspectReporter;
    openImpl?: InspectorOpener;
  } = {},
): Promise<InspectOptions | null> {
  const host = options.host ?? DEFAULT_INSPECT_HOST;
  const stderr = options.stderr ?? process.stderr;
  try {
    const inspectOptions = await openInspectorFromArgs(argv, host, options.openImpl);
    if (!inspectOptions) return null;
    const paused = inspectOptions.breakOnStart ? " (paused on start)" : "";
    stderr.write(`Inspector listening on ${host}:${inspectOptions.port}${paused}\n`);
    return inspectOptions;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`Failed to open inspector: ${message}\n`);
    return null;
  }
}
