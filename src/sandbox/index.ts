import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import type { SandboxRunner, SandboxConfig } from "./types.ts";
import { DEFAULT_SANDBOX_CONFIG } from "./types.ts";
import {
  detectBestSandboxType,
  createFileProbeCache,
  SANDBOX_PROBE_CACHE_TTL_MS,
  type SandboxProbeCache,
} from "./detect.ts";
import { NodeSandboxRunner } from "./node-runner.ts";
import { DockerSandboxRunner } from "./docker-runner.ts";

export * from "./types.ts";
export {
  detectBestSandboxType,
  detectDocker,
  detectPodman,
  createFileProbeCache,
  SANDBOX_PROBE_CACHE_TTL_MS,
  type SandboxProbeCache,
  type SandboxProbeCacheEntry,
} from "./detect.ts";
export { NodeSandboxRunner } from "./node-runner.ts";
export { DockerSandboxRunner } from "./docker-runner.ts";

class NoopSandboxRunner implements SandboxRunner {
  readonly type = "none" as const;
  readonly isolation = "none" as const;

  async execute(options: any): Promise<any> {
    throw new Error("Sandbox is disabled");
  }

  async cleanup(): Promise<void> {}
}

const PROBE_CACHE_FILE = "sandbox-probe-cache.json";

/**
 * Data root for the probe cache. Mirrors `getDataRoot()` in session-store.ts
 * (AGENT_DATA_DIR env → ~/.mini-agent) without importing that heavy module,
 * keeping the sandbox detection path light on the first-frame critical path.
 */
function probeCacheDir(): string {
  return path.resolve(
    process.env.AGENT_DATA_DIR ?? path.join(os.homedir(), ".mini-agent"),
  );
}

/** Opt out of the cross-launch probe cache (default: enabled). */
function probeCacheEnabled(): boolean {
  const value = process.env.MINI_AGENT_SANDBOX_PROBE_CACHE?.trim().toLowerCase();
  if (value === undefined) return true;
  return !["0", "false", "off"].includes(value);
}

function probeCacheTtlMs(): number {
  const raw = process.env.MINI_AGENT_SANDBOX_PROBE_CACHE_MS?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  return SANDBOX_PROBE_CACHE_TTL_MS;
}

export async function createSandboxRunner(
  config: Partial<SandboxConfig> = {},
): Promise<SandboxRunner> {
  const fullConfig = { ...DEFAULT_SANDBOX_CONFIG, ...config };

  // Only "auto" mode performs the container probes, so only "auto" benefits
  // from the persisted probe cache. A warm cache makes re-launches skip the
  // `docker --version` / `podman --version` subprocess spawns that otherwise
  // sit on the TUI/CLI first-frame critical path.
  const effectiveType = fullConfig.type ?? "auto";
  const cache: SandboxProbeCache | undefined =
    effectiveType === "auto" && probeCacheEnabled()
      ? createFileProbeCache(probeCacheDir(), PROBE_CACHE_FILE)
      : undefined;

  const sandboxType = await detectBestSandboxType(fullConfig, {
    ...(cache ? { cache } : {}),
    ttlMs: probeCacheTtlMs(),
  });

  switch (sandboxType) {
    case "docker":
      return new DockerSandboxRunner(fullConfig.dockerImage);
    case "node":
      return new NodeSandboxRunner();
    case "none":
      return new NoopSandboxRunner();
  }
}

/**
 * Drop the persisted probe cache so the next `createSandboxRunner` re-probes
 * the container runtimes (useful after installing/enabling Docker/Podman).
 * No-op when the cache file does not exist.
 */
export async function clearSandboxProbeCache(): Promise<void> {
  await rm(path.join(probeCacheDir(), PROBE_CACHE_FILE), { force: true }).catch(
    () => undefined,
  );
}
