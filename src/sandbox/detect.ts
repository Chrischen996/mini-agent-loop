import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SandboxConfig, SandboxType } from "./types.ts";

const execFileAsync = promisify(execFile);

export async function detectDocker(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("docker", ["--version"], {
      timeout: 2000,
    });
    return stdout.includes("Docker version");
  } catch {
    return false;
  }
}

export async function detectPodman(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("podman", ["--version"], {
      timeout: 2000,
    });
    return stdout.includes("podman version");
  } catch {
    return false;
  }
}

/**
 * Default time-to-live for the persisted container-probe result. Within this
 * window repeated launches reuse the last probe instead of spawning
 * `docker --version` / `podman --version` subprocesses again on the
 * first-frame critical path. Override with MINI_AGENT_SANDBOX_PROBE_CACHE_MS.
 */
export const SANDBOX_PROBE_CACHE_TTL_MS = 60 * 60 * 1000; // 1h

/** Persisted container-probe snapshot. */
export interface SandboxProbeCacheEntry {
  docker: boolean;
  podman: boolean;
  checkedAt: number;
}

/**
 * Abstraction over where probe results are cached. File-backed implementations
 * survive across process launches (the TUI case); in-memory ones do not.
 * Both read() and write() must be best-effort: a missing or read-only
 * location must never break sandbox detection.
 */
export interface SandboxProbeCache {
  read(): Promise<SandboxProbeCacheEntry | undefined>;
  write(entry: SandboxProbeCacheEntry): Promise<void>;
}

/**
 * File-backed probe cache rooted at `dir` (default file
 * `sandbox-probe-cache.json`). Safe on a missing or read-only directory:
 * reads return undefined, writes are swallowed.
 */
export function createFileProbeCache(
  dir: string,
  filename = "sandbox-probe-cache.json",
): SandboxProbeCache {
  const file = join(dir, filename);
  return {
    async read() {
      try {
        const raw = await readFile(file, "utf8");
        const parsed = JSON.parse(raw) as Partial<SandboxProbeCacheEntry>;
        if (
          typeof parsed.docker === "boolean" &&
          typeof parsed.podman === "boolean" &&
          typeof parsed.checkedAt === "number"
        ) {
          return { docker: parsed.docker, podman: parsed.podman, checkedAt: parsed.checkedAt };
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
    async write(entry) {
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(file, JSON.stringify(entry), "utf8");
      } catch {
        // Best-effort: a read-only or missing dir must not break detection.
      }
    },
  };
}

export async function detectBestSandboxType(
  config: SandboxConfig,
  discovery: {
    platform?: NodeJS.Platform;
    docker?: () => Promise<boolean>;
    podman?: () => Promise<boolean>;
    /** Optional probe-result cache (in-memory or file-backed). */
    cache?: SandboxProbeCache;
    /** Cache TTL in ms. Defaults to SANDBOX_PROBE_CACHE_TTL_MS. */
    ttlMs?: number;
  } = {},
): Promise<SandboxType> {
  const platform = discovery.platform ?? process.platform;
  if (!config.enabled || config.mode === "disabled" || config.type === "none") {
    return "none";
  }

  if (config.type === "docker") {
    const probe = await probeContainers(discovery);
    if (!probe.docker) {
      throw new Error("Docker sandbox requested but Docker is not available");
    }
    return "docker";
  }

  if (config.type === "node") {
    if (config.mode === "required") {
      throw new Error("Secure sandbox required but Node process isolation was requested");
    }
    return "node";
  }

  // Windows auto mode uses the host shell rather than implicitly switching
  // execution into a Linux container just because Docker is installed.
  // Process isolation is not a secure sandbox: required mode must fail closed.
  if (platform === "win32" && config.mode === "required") {
    throw new Error("Secure sandbox required: Windows auto mode cannot provide it; explicitly configure type 'docker' with a working Linux container runtime");
  }

  // Non-Windows auto mode: probe container runtimes in parallel, consulting a
  // cache so repeated launches do not re-spawn `docker --version` /
  // `podman --version` on the first-frame path.
  if (platform !== "win32") {
    const probe = await probeContainers(discovery);
    if (probe.docker || probe.podman) {
      return "docker";
    }
  }

  if (config.mode === "required") {
    throw new Error("Secure sandbox required but Docker/Podman is not available");
  }
  return "node";
}

/**
 * Resolve the docker + podman availability, preferring a fresh cached result.
 *
 * Probes run in parallel, so worst-case wall time is `max(docker, podman)`
 * instead of `docker + podman`. A warm cache makes this O(read), which is the
 * whole point for fast TUI/CLI startup. Probe failures degrade to `false`
 * (a missing runtime) rather than rejecting.
 */
async function probeContainers(discovery: {
  docker?: () => Promise<boolean>;
  podman?: () => Promise<boolean>;
  cache?: SandboxProbeCache;
  ttlMs?: number;
}): Promise<SandboxProbeCacheEntry> {
  const docker = discovery.docker ?? detectDocker;
  const podman = discovery.podman ?? detectPodman;
  const cache = discovery.cache;
  const ttlMs = discovery.ttlMs ?? SANDBOX_PROBE_CACHE_TTL_MS;

  if (cache) {
    const cached = await cache.read();
    if (cached && Date.now() - cached.checkedAt < ttlMs) {
      return cached;
    }
  }

  const [dockerHit, podmanHit] = await Promise.all([
    docker().catch(() => false),
    podman().catch(() => false),
  ]);
  const entry: SandboxProbeCacheEntry = {
    docker: dockerHit,
    podman: podmanHit,
    checkedAt: Date.now(),
  };
  if (cache) {
    await cache.write(entry).catch(() => undefined);
  }
  return entry;
}
