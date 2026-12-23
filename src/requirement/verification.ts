/**
 * Host-driven verification for the `/specdev` loop.
 *
 * The reviewer is a read-only model: it can judge code, but it cannot be
 * trusted to have actually run the tests. This module is the host's objective
 * counterweight. Between the coder and the reviewer the host runs a fixed
 * whitelist of project scripts (`test` / `typecheck` / `build`, chosen from
 * the root `package.json` — never a command the model invented), captures the
 * real exit code and the stdout/stderr streams, and produces a deterministic
 * gate: a reviewer "all criteria passed" verdict is only honoured when every
 * required command actually passed. A failing or skipped command always forces
 * the round to a gap report, no matter what the reviewer said.
 *
 * The pure parts (types, command selection, the gate, prompt/report building,
 * stream truncation) live here so they are testable without spawning anything.
 * Only the default command executor touches the filesystem and process tree.
 */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { terminateProcessTree } from "../process-tree.ts";
import type { PermissionMode } from "../permissions.ts";
import type { CriterionJudgement } from "./loop.ts";

/** The three required command categories. The model never names a command. */
export const VERIFICATION_COMMANDS = ["test", "typecheck", "build"] as const;
export type VerificationCommand = (typeof VERIFICATION_COMMANDS)[number];

export type VerificationStatus = "passed" | "failed" | "skipped";

/** One command's real execution result, exactly as the reviewer must see it. */
export interface VerificationResult {
  command: string;
  status: VerificationStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True when the host's wall-clock budget expired and the process tree was killed. */
  timedOut?: boolean;
  /** Required when `status === "skipped"`: why the command did not run. */
  reason?: string;
}

export interface VerificationReport {
  cwd: string;
  results: VerificationResult[];
  /**
   * The permission mode captured before the run began (see
   * `RunVerificationOptions.permissionMode`). It is the discriminator for the
   * deterministic gate: a `plan` run intentionally spawns nothing (read-only),
   * so its skipped commands carry no test evidence and must not block approval
   * on their own; a `bypass` run that failed or skipped a required command
   * DOES block, regardless of what the reviewer said.
   */
  permissionMode: PermissionMode;
  /** Informational: true when the host spawned at least one command. */
  executed: boolean;
}

/** Per-stream byte cap. Head and tail are kept; the middle is elided. */
export const DEFAULT_STREAM_CAP = 16 * 1024;
/** Per-command wall-clock budget before the host kills the process tree. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

export interface RunVerificationOptions {
  cwd: string;
  /** Explicit command list; defaults to the full `test`/`typecheck`/`build` whitelist. */
  commands?: readonly VerificationCommand[];
  /**
   * The permission mode captured *before* the spec run started. When it is
   * `plan`, no command is executed (read-only): every entry is `skipped` with
   * a reason. This is why the host must not inherit the coder's temporary
   * `bypass`.
   */
  permissionMode?: PermissionMode;
  signal?: AbortSignal;
  timeoutMs?: number;
  streamCapBytes?: number;
  /** Injectable executor so tests never spawn a real process. */
  execute?: CommandExecutor;
}

/** The host's real executor: spawn a process group, cap the streams, kill on timeout/abort. */
export type CommandOutcome = { stdout: string; stderr: string; exitCode: number; durationMs: number; timedOut?: boolean };
export type CommandExecutor = (
  command: string,
  args: string[],
  opts: { cwd: string; signal?: AbortSignal; timeoutMs: number; streamCapBytes?: number },
) => Promise<CommandOutcome>;

/**
 * Keep the head and tail of a stream, eliding the middle. The cap is in
 * UTF-8 BYTES (measured, not character counts — a CJK log line is 3x the
 * bytes of ASCII), so a 16 KiB cap stays a 16 KiB cap regardless of
 * encoding. A truncated stream still carries the marker plus the exact
 * elided byte length; the exit code and wall-clock duration are never
 * truncated and remain the source of truth.
 */
export function headTail(text: string, capBytes: number): string {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= capBytes) return text;
  const buf = Buffer.from(text, "utf8");
  const half = Math.floor(capBytes / 2);
  const elided = total - capBytes;
  return `${buf.subarray(0, half).toString("utf8")}\n…[${elided} bytes truncated]…\n${buf.subarray(total - half).toString("utf8")}`;
}

/**
 * Bounded in-memory stream accumulator for the default executor: keeps at
 * most `capBytes` of output (head + rolling tail) no matter how much the
 * child prints, so a chatty build cannot grow the TUI process heap.
 * Below the cap the full stream is retained (short runs stay lossless);
 * past the cap the middle is dropped with an explicit marker.
 */
class CappedStream {
  private readonly half: number;
  private full: Buffer = Buffer.alloc(0);
  private head: Buffer = Buffer.alloc(0);
  private tail: Buffer = Buffer.alloc(0);
  private total = 0;
  private overCap = false;
  constructor(capBytes: number) {
    this.half = Math.max(1, Math.floor(capBytes / 2));
  }
  push(chunk: Buffer): void {
    if (!this.overCap) {
      this.full = Buffer.concat([this.full, chunk]);
      this.total += chunk.length;
      if (this.total > this.half * 2) {
        this.overCap = true;
        this.head = Buffer.from(this.full.subarray(0, this.half));
        this.tail = Buffer.from(this.full.subarray(Math.max(0, this.full.length - this.half)));
        this.full = Buffer.alloc(0);
      }
      return;
    }
    this.total += chunk.length;
    this.tail = Buffer.concat([this.tail, chunk]);
    if (this.tail.length > this.half) this.tail = this.tail.subarray(this.tail.length - this.half);
  }
  snapshot(): string {
    if (!this.overCap) return this.full.toString("utf8");
    const elidedBytes = Math.max(0, this.total - this.head.length - this.tail.length);
    return `${this.head.toString("utf8")}\n…[${elidedBytes} bytes truncated]…\n${this.tail.toString("utf8")}`;
  }
}

/** The command list the host will run: the intersection of the whitelist with the configured scripts. */
export function selectVerificationCommands(
  scripts: Record<string, string> | undefined,
  requested: readonly VerificationCommand[] = VERIFICATION_COMMANDS,
): VerificationCommand[] {
  const have = scripts ?? {};
  return requested.filter((name) => typeof have[name] === "string");
}

/**
 * The deterministic gate. A run may be approved only when EVERY required
 * command is `passed`. A `failed` command or a `skipped` one (missing script,
 * read-only permission, dependency not installed) both block approval — the
 * host never lets a model verdict paper over an un-run test.
 *
 * Returns the blocking results (empty when the whole set passed).
 */
export function blockingVerification(
  results: VerificationResult[],
  required: readonly VerificationCommand[] = VERIFICATION_COMMANDS,
): VerificationResult[] {
  return required.filter((command) => {
    const match = results.find((result) => result.command === command);
    return !match || match.status !== "passed";
  }).map((command) =>
    results.find((result) => result.command === command)
      ?? { command, status: "skipped", exitCode: null, stdout: "", stderr: "", durationMs: 0, reason: "command was never executed" },
  );
}

/** True when no required command is blocked — i.e. every required command passed. */
export function verificationPassed(
  results: VerificationResult[],
  required: readonly VerificationCommand[] = VERIFICATION_COMMANDS,
): boolean {
  return blockingVerification(results, required).length === 0;
}

/**
 * The deterministic approval gate. A reviewer "all criteria passed" verdict is
 * honoured only when the host actually verified the work:
 *
 * - An EMPTY report means no host verification was wired at all (the
 *   pre-P1-4 preview / test harness path): the gate stays inactive so those
 *   runs keep their reviewer-only behaviour.
 * - Once the host verification IS wired, positive evidence is required
 *   regardless of permission mode. In `plan` mode the runner records every
 *   command as skipped (read-only by design); skipped is NOT a pass, so a
 *   plan-mode run can never reach `done` on test evidence. In `bypass` mode
 *   any required command that failed or was skipped blocks approval — the
 *   host never lets a model verdict paper over an un-run test.
 */
export function verificationGateBlocked(
  report: Pick<VerificationReport, "permissionMode" | "results">,
  required: readonly VerificationCommand[] = VERIFICATION_COMMANDS,
): boolean {
  // No host evidence at all (the executor was never wired): the gate is
  // inactive, so a reviewer verdict stands on its own (preview/test path).
  if (report.results.length === 0) return false;
  // Host verification is wired: approval now requires every required command
  // to have actually passed — failed OR skipped (missing script, read-only
  // permission, dependency not installed, timeout) both block.
  return !verificationPassed(report.results, required);
}

/**
 * Run the host verification commands and return their structured results.
 *
 * - In `plan` permission mode nothing is spawned: each entry is `skipped`.
 * - A command whose script is not configured in `package.json` is `skipped`.
 * - Every executed command is capped in wall-clock time and stream size, and
 *   its process tree is terminated on timeout or abort.
 */
export async function runHostVerification(options: RunVerificationOptions): Promise<VerificationReport> {
  const { cwd } = options;
  const commands = options.commands ?? VERIFICATION_COMMANDS;
  // Host verification is not a user-facing tool call. Do not let `ask` turn
  // into implicit permission to spawn project commands.
  const planMode = options.permissionMode !== "bypass";
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const cap = options.streamCapBytes ?? DEFAULT_STREAM_CAP;
  const execute = options.execute ?? defaultCommandExecutor();

  let scripts: Record<string, string> = {};
  if (!planMode) {
    try {
      const parsed = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      scripts = parsed.scripts ?? {};
    } catch {
      scripts = {};
    }
  }

  const results: VerificationResult[] = [];
  let executed = false;
  for (const command of commands) {
    const result: VerificationResult = {
      command,
      status: "skipped",
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
    if (planMode) {
      result.reason = options.permissionMode === "ask"
        ? "permission mode is ask; host verification is not an approved tool call, so no commands were run"
        : "permission mode is plan (read-only); the host ran no verification commands";
      results.push(result);
      continue;
    }
    if (options.signal?.aborted) {
      result.reason = "the run was cancelled before this command started";
      results.push(result);
      continue;
    }
    if (typeof scripts[command] !== "string") {
      result.reason = `no '${command}' script is configured in package.json`;
      results.push(result);
      continue;
    }
    const args = ["run", command, "--if-present"];
    const outcome = await execute("npm", args, { cwd, signal: options.signal, timeoutMs, streamCapBytes: cap });
    result.stdout = headTail(outcome.stdout, cap);
    result.stderr = headTail(outcome.stderr, cap);
    result.exitCode = outcome.exitCode;
    result.durationMs = outcome.durationMs;
    if (outcome.timedOut === true) {
      result.timedOut = true;
      result.reason = `command timed out after ${timeoutMs}ms`;
    }
    result.status = outcome.exitCode === 0 ? "passed" : "failed";
    executed = true;
    results.push(result);
  }
  return {
    cwd,
    results,
    permissionMode: options.permissionMode ?? "plan",
    executed,
  };
}

/** The default, real executor: spawn a detached process group, stream it with a bounded buffer, kill on timeout/abort. */
export function defaultCommandExecutor(): CommandExecutor {
  return (command, args, opts) => new Promise<CommandOutcome>((resolve) => {
    const started = Date.now();
    const cap = opts.streamCapBytes ?? DEFAULT_STREAM_CAP;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      detached: true,
      env: { ...process.env, CI: process.env.CI ?? "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = new CappedStream(cap);
    const stderr = new CappedStream(cap);
    let settled = false;
    let timedOut = false;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        stdout: stdout.snapshot(),
        stderr: stderr.snapshot(),
        exitCode,
        durationMs: Date.now() - started,
        ...(timedOut ? { timedOut: true } : {}),
      });
    };
    let timer: NodeJS.Timeout | undefined;
    const onTimeout = (): void => {
      timedOut = true;
      terminateProcessTree(child, "SIGKILL");
      finish(124);
    };
    if (opts.timeoutMs > 0) timer = setTimeout(onTimeout, opts.timeoutMs);
    const onAbort = (): void => {
      terminateProcessTree(child, "SIGTERM");
      finish(130);
    };
    if (opts.signal?.aborted) {
      onAbort();
    } else {
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk: Buffer) => { stdout.push(chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr.push(chunk); });
    child.on("error", (error) => {
      stderr.push(Buffer.from(error.message, "utf8"));
      finish(1);
    });
    child.on("exit", (code) => {
      finish(timedOut ? 124 : code ?? 1);
    });
  });
}

/**
 * A markdown block describing the host's real verification results, ready to
 * append to the reviewer's prompt so it can judge against actual test output
 * instead of the coder's self-report.
 */
export function formatVerificationReport(results: VerificationResult[]): string {
  if (results.length === 0) return "";
  const lines: string[] = [
    "宿主验证（Host Verification，由宿主直接执行，非模型自述）：",
  ];
  for (const result of results) {
    const marker = result.status === "passed" ? "PASS" : result.status === "failed" ? "FAIL" : "SKIPPED";
    const code = result.exitCode === null ? "" : ` (exit ${result.exitCode})`;
    lines.push(`- ${result.command}: ${marker}${code}${result.reason ? ` — ${result.reason}` : ""}`);
    if (result.status === "failed") {
      const tail = (result.stderr || result.stdout).split("\n").filter((l) => l.trim()).slice(-25).join("\n");
      if (tail) lines.push(`    失败输出摘录：\n${indent(tail)}`);
    }
  }
  return lines.join("\n");
}

/**
 * The failed/skipped commands the next coder round must fix, with their
 * output, so the coder knows exactly what failed rather than re-guessing.
 */
export function buildVerificationRetryInstruction(results: VerificationResult[]): string {
  const blocked = blockingVerification(results);
  if (blocked.length === 0) return "";
  const lines: string[] = [
    "宿主验证未通过（这些命令由宿主真实执行，不是模型自述；必须修复到全部通过，跳过/失败都不能算通过）：",
  ];
  for (const result of blocked) {
    lines.push(`- ${result.command} [${result.status.toUpperCase()}]${result.reason ? ` — ${result.reason}` : ""}`);
    const tail = (result.stderr || result.stdout).split("\n").filter((l) => l.trim()).slice(-25);
    if (tail.length > 0) lines.push(`  输出摘录：\n${indent(tail.join("\n"))}`);
  }
  return lines.join("\n");
}

function indent(text: string): string {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

/**
 * The synthetic gap used to demote a reviewer "done" verdict when the host's
 * verification did not fully pass. Carrying it in the gaps list keeps the
 * budget/decision machinery unchanged while making the failure real. The
 * evidence is bounded but concrete: each blocked command's status, reason and
 * a short output excerpt, so the next coder round (or the user) sees WHAT
 * failed, not just that "host verification" failed.
 */
export function verificationGap(results: VerificationResult[]): CriterionJudgement {
  const blocked = blockingVerification(results);
  const detail = blocked
    .map((result) => {
      const marker = result.status.toUpperCase() + (result.timedOut ? " (timed out)" : "");
      const reason = result.reason ? ` — ${result.reason}` : "";
      const output = (result.stderr || result.stdout || "")
        .split("\n")
        .filter((line) => line.trim())
        .slice(-3)
        .join(" | ")
        .slice(0, 400);
      return `- ${result.command} ${marker}${reason}${output ? `\n    ${output}` : ""}`;
    })
    .join("\n");
  return {
    criterion: "host verification",
    passed: false,
    evidence: `host ran: ${results.map((r) => `${r.command}=${r.status}`).join(", ") || "(none)"}; blocked: ${blocked.map((r) => r.command).join(", ") || "none"}\n${detail}`.slice(0, 1200),
  };
}
