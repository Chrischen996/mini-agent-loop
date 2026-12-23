import { spawn } from "node:child_process";
import { platform } from "node:os";
import { SANDBOX_MAX_OUTPUT_BYTES, type SandboxRunner, type SandboxExecOptions, type SandboxResult } from "./types.ts";
import { terminateProcessTree } from "../process-tree.ts";
import { createBoundedOutput } from "../bounded-output.ts";

const INHERITED_ENVIRONMENT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "TERM",
  "CI",
]);

// Windows environment variable names are case-insensitive, so keep this list
// lowercased and match against lowercased host keys.
const WINDOWS_INHERITED_ENVIRONMENT = new Set([
  ...[...INHERITED_ENVIRONMENT].map((name) => name.toLowerCase()),
  "systemroot",
  "windir",
  "pathext",
  "comspec",
  "username",
  "userprofile",
  "allusersprofile",
  "appdata",
  "localappdata",
  "programdata",
]);

export class NodeSandboxRunner implements SandboxRunner {
  readonly type = "node" as const;
  readonly isolation = "process-isolation" as const;

  async execute(options: SandboxExecOptions): Promise<SandboxResult> {
    const {
      command,
      args = [],
      cwd,
      env = {},
      timeout = 30000,
      allowNetwork = false,
      stdin,
      signal,
    } = options;

    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error("Operation aborted"), { name: "AbortError" }));
    }

    return new Promise((resolve, reject) => {
      const finalEnv = this.prepareEnvironment(env, allowNetwork);
      const proc = spawn(command, args, {
        cwd,
        env: finalEnv,
        shell: false,
        detached: platform() !== "win32",
      });

      const stdoutCapture = createBoundedOutput(SANDBOX_MAX_OUTPUT_BYTES);
      const stderrCapture = createBoundedOutput(SANDBOX_MAX_OUTPUT_BYTES);
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let forceKillHandle: NodeJS.Timeout | undefined;
      let settled = false;
      let aborted = false;

      const clearTimeoutHandle = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
        if (forceKillHandle) {
          clearTimeout(forceKillHandle);
          forceKillHandle = undefined;
        }
        signal?.removeEventListener("abort", abort);
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeoutHandle();
        reject(error);
      };

      const abort = () => {
        aborted = true;
        terminateProcessTree(proc);
        if (!forceKillHandle) {
          forceKillHandle = setTimeout(() => {
            forceKillHandle = undefined;
            terminateProcessTree(proc, "SIGKILL");
          }, 1_000);
        }
      };

      // A long-running command can stream unbounded output. Keeping only the
      // first N bytes (and reporting truncation) prevents the TUI process from
      // growing until the event loop stalls or the app is killed.
      const collect = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
        if (stream === "stdout") stdoutCapture.push(chunk);
        else stderrCapture.push(chunk);
      };

      proc.stdout?.on("data", (chunk) => collect(chunk, "stdout"));
      proc.stderr?.on("data", (chunk) => collect(chunk, "stderr"));

      if (stdin) {
        proc.stdin?.write(stdin);
        proc.stdin?.end();
      }

      proc.on("error", (err) => {
        clearTimeoutHandle();
        fail(new Error(`Failed to spawn process: ${err.message}`));
      });

      proc.on("close", (exitCode, signal) => {
        clearTimeoutHandle();
        if (settled) return;
        settled = true;
        if (aborted) {
          const error = Object.assign(new Error("Operation aborted"), { name: "AbortError" });
          reject(error);
          return;
        }
        resolve({
          exitCode: exitCode ?? -1,
          timedOut,
          signal: signal ?? undefined,
          stdout: stdoutCapture.text(),
          stderr: stderrCapture.text(),
          ...(stdoutCapture.truncated || stderrCapture.truncated ? { truncated: true } : {}),
        });
      });

      if (timeout) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          terminateProcessTree(proc);
          if (!forceKillHandle) {
            forceKillHandle = setTimeout(() => {
              forceKillHandle = undefined;
              terminateProcessTree(proc, "SIGKILL");
            }, 1_000);
          }
        }, timeout);
      }
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async cleanup(): Promise<void> {
    // Node runner doesn't need cleanup
  }

  private prepareEnvironment(
    userEnv: Record<string, string>,
    allowNetwork: boolean,
  ): Record<string, string> {
    const env: Record<string, string> = {};
    
    // Process isolation is not a secure sandbox. Keep credentials out of the
    // child by default while preserving enough environment for common tools.
    const onWindows = process.platform === "win32";
    for (const [key, value] of Object.entries(process.env)) {
      if (onWindows) {
        if (!WINDOWS_INHERITED_ENVIRONMENT.has(key.toLowerCase()) && !key.startsWith("LC_")) continue;
      } else if (!INHERITED_ENVIRONMENT.has(key) && !key.startsWith("LC_")) {
        continue;
      }
      if (value !== undefined) {
        env[key] = value;
      }
    }
    
    Object.assign(env, userEnv);

    if (!allowNetwork) {
      env.http_proxy = "http://127.0.0.1:0";
      env.https_proxy = "http://127.0.0.1:0";
      env.HTTP_PROXY = "http://127.0.0.1:0";
      env.HTTPS_PROXY = "http://127.0.0.1:0";
      env.no_proxy = "";
      env.NO_PROXY = "";
    }

    // Resource limits via environment (Node.js specific)
    if (!env.NODE_OPTIONS) {
      env.NODE_OPTIONS = "--max-old-space-size=512";
    }

    return env;
  }
}
