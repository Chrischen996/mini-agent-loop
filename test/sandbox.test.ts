import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { contentAsString } from "../src/content.ts";
import {
  clearSandboxProbeCache,
  createFileProbeCache,
  createSandboxRunner,
  detectDocker,
  detectBestSandboxType,
  NodeSandboxRunner,
  SANDBOX_PROBE_CACHE_TTL_MS,
  type SandboxConfig,
  type SandboxProbeCache,
  type SandboxProbeCacheEntry,
} from "../src/sandbox/index.ts";

async function withTempDir(callback: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "mini-agent-sandbox-"));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("sandbox detection", () => {
  it("detects available sandbox types", async () => {
    const hasDocker = await detectDocker();
    assert.equal(typeof hasDocker, "boolean");

    const config: SandboxConfig = { enabled: true, type: "auto" };
    const sandboxType = await detectBestSandboxType(config);
    assert.ok(["docker", "node", "none"].includes(sandboxType));
  });

  it("respects disabled sandbox config", async () => {
    const sandboxType = await detectBestSandboxType({ enabled: false });
    assert.equal(sandboxType, "none");
  });

  it("forces node sandbox when requested", async () => {
    const sandboxType = await detectBestSandboxType({ enabled: true, type: "node" });
    assert.equal(sandboxType, "node");
  });

  it("fails closed when secure sandbox is required but only Node is selected", async () => {
    await assert.rejects(
      () => detectBestSandboxType({ enabled: true, mode: "required", type: "node" }),
      /Secure sandbox required/,
    );
  });

  it("prefers node isolation over docker on Windows in auto mode", async () => {
    const sandboxType = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      { platform: "win32", docker: async () => true, podman: async () => true },
    );
    assert.equal(sandboxType, "node");
  });

  it("fails closed on Windows auto mode with required sandbox", async () => {
    await assert.rejects(
      () =>
        detectBestSandboxType(
          { enabled: true, type: "auto", mode: "required" },
          { platform: "win32", docker: async () => true, podman: async () => true },
        ),
      /Secure sandbox required/,
    );
  });

  it("still prefers docker in auto mode off Windows", async () => {
    const sandboxType = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      { platform: "linux", docker: async () => true, podman: async () => false },
    );
    assert.equal(sandboxType, "docker");
  });

  it("keeps explicit docker on Windows fail-closed when unavailable", async () => {
    await assert.rejects(
      () =>
        detectBestSandboxType(
          { enabled: true, type: "docker" },
          { platform: "win32", docker: async () => false, podman: async () => false },
        ),
      /Docker is not available/,
    );
  });
});

describe("sandbox probe caching + parallel detection", () => {
  function memoryCache(initial?: SandboxProbeCacheEntry): SandboxProbeCache {
    let stored = initial;
    return {
      async read() { return stored; },
      async write(entry) { stored = entry; },
    };
  }

  it("skips probes when a fresh cache entry is present", async () => {
    let dockerCalls = 0;
    let podmanCalls = 0;
    const cached: SandboxProbeCacheEntry = { docker: true, podman: false, checkedAt: Date.now() };
    const sandboxType = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      {
        platform: "linux",
        docker: async () => { dockerCalls++; return true; },
        podman: async () => { podmanCalls++; return true; },
        cache: memoryCache(cached),
      },
    );
    assert.equal(sandboxType, "docker");
    assert.equal(dockerCalls, 0, "fresh cache should skip the docker probe");
    assert.equal(podmanCalls, 0, "fresh cache should skip the podman probe");
  });

  it("re-probes when the cache entry is stale", async () => {
    let dockerCalls = 0;
    const stale: SandboxProbeCacheEntry = {
      docker: false,
      podman: false,
      checkedAt: Date.now() - (SANDBOX_PROBE_CACHE_TTL_MS + 1000),
    };
    const sandboxType = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      {
        platform: "linux",
        docker: async () => { dockerCalls++; return true; },
        podman: async () => false,
        cache: memoryCache(stale),
        ttlMs: SANDBOX_PROBE_CACHE_TTL_MS,
      },
    );
    assert.equal(sandboxType, "docker");
    assert.equal(dockerCalls, 1, "stale cache should trigger a re-probe");
  });

  it("probes docker and podman in parallel and writes the cache", async () => {
    let running = 0;
    let maxConcurrent = 0;
    const track = () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      return new Promise<boolean>((resolve) => {
        setTimeout(() => {
          running--;
          resolve(true);
        }, 20);
      });
    };
    let written: SandboxProbeCacheEntry | undefined;
    const result = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      {
        platform: "linux",
        docker: track,
        podman: track,
        cache: {
          read: async () => undefined,
          write: async (entry) => { written = entry; },
        },
      },
    );
    assert.equal(result, "docker");
    assert.equal(maxConcurrent, 2, "docker + podman probes should run concurrently");
    assert.ok(written, "probe result should be written to the cache");
    assert.deepEqual({ docker: written!.docker, podman: written!.podman }, { docker: true, podman: true });
  });

  it("treats a failed podman probe as unavailable without rejecting", async () => {
    const result = await detectBestSandboxType(
      { enabled: true, type: "auto" },
      {
        platform: "linux",
        docker: async () => false,
        podman: async () => { throw new Error("boom"); },
      },
    );
    assert.equal(result, "node");
  });

  it("createFileProbeCache round-trips entries on disk", async () => {
    await withTempDir(async (dir) => {
      const cache = createFileProbeCache(dir);
      assert.equal(await cache.read(), undefined, "missing file reads as undefined");
      const entry: SandboxProbeCacheEntry = { docker: true, podman: false, checkedAt: Date.now() };
      await cache.write(entry);
      assert.deepEqual(await cache.read(), entry);
    });
  });

  it("createFileProbeCache tolerates a corrupt file", async () => {
    await withTempDir(async (dir) => {
      await writeFile(path.join(dir, "sandbox-probe-cache.json"), "not json", "utf8");
      const cache = createFileProbeCache(dir);
      assert.equal(await cache.read(), undefined, "corrupt file reads as undefined");
    });
  });

  it("clearSandboxProbeCache removes the persisted entry", async () => {
    await withTempDir(async (dir) => {
      process.env.AGENT_DATA_DIR = dir;
      try {
        const cache = createFileProbeCache(dir);
        await cache.write({ docker: true, podman: true, checkedAt: Date.now() });
        await clearSandboxProbeCache();
        assert.equal(await cache.read(), undefined, "cleared cache reads as undefined");
      } finally {
        delete process.env.AGENT_DATA_DIR;
      }
    });
  });
});

describe("NodeSandboxRunner", () => {
  it("executes simple commands", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      assert.equal(runner.isolation, "process-isolation");
      const result = await runner.execute({
        command: "echo",
        args: ["hello world"],
        cwd,
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /hello world/);
      assert.equal(result.timedOut, false);
    });
  });

  it("captures stderr", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "console.error('test error')"],
        cwd,
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stderr, /test error/);
    });
  });

  it("caps captured output instead of growing without bound", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(300000))"],
        cwd,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.truncated, true);
      assert.ok(
        Buffer.byteLength(result.stdout, "utf8") <= 100 * 1024 + 256,
        `stdout grew past the cap: ${Buffer.byteLength(result.stdout, "utf8")}`,
      );
      assert.match(result.stdout, /bytes omitted/);
    });
  });

  it("does not let a stdout flood starve the stderr budget", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(200000)); process.stderr.write('important-error')"],
        cwd,
      });
      assert.equal(result.truncated, true);
      assert.match(result.stderr, /important-error/, "stderr keeps its own budget");
      assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 100 * 1024 + 256);
      assert.ok(Buffer.byteLength(result.stderr, "utf8") <= 100 * 1024 + 256);
    });
  });

  it("enforces timeout", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "sleep",
        args: ["5"],
        cwd,
        timeout: 500,
      });
      assert.equal(result.timedOut, true);
      assert.notEqual(result.exitCode, 0);
    });
  });

  it("terminates shell descendants when a command times out", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const startedAt = Date.now();
      const result = await runner.execute({
        command: "bash",
        args: ["-lc", "sleep 30"],
        cwd,
        timeout: 100,
      });

      assert.equal(result.timedOut, true);
      assert.ok(Date.now() - startedAt < 2_000, "timeout should not wait for shell descendants");
    });
  });

  it("stops a shell and its descendants when aborted", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const controller = new AbortController();
      const execution = runner.execute({
        command: "bash",
        args: ["-lc", "sleep 30"],
        cwd,
        timeout: 30_000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 25);

      await assert.rejects(execution, (error: Error) => error.name === "AbortError");
    });
  });

  it("handles non-zero exit codes", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "process.exit(42)"],
        cwd,
      });
      assert.equal(result.exitCode, 42);
    });
  });

  it("sets network blocking proxy vars", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "console.log(process.env.https_proxy)"],
        cwd,
        allowNetwork: false,
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /http:\/\/127\.0\.0\.1:0/);
    });
  });

  it("allows network when requested", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "console.log(process.env.https_proxy || 'none')"],
        cwd,
        allowNetwork: true,
      });
      assert.equal(result.exitCode, 0);
    });
  });

  it("passes custom environment variables", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "node",
        args: ["-e", "console.log(process.env.TEST_VAR)"],
        cwd,
        env: { TEST_VAR: "custom_value" },
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /custom_value/);
    });
  });

  it("does not inherit arbitrary host environment variables", async () => {
    await withTempDir(async (cwd) => {
      const key = "MINI_AGENT_SANDBOX_TEST_SECRET";
      const previous = process.env[key];
      process.env[key] = "must-not-leak";
      try {
        const runner = new NodeSandboxRunner();
        const result = await runner.execute({
          command: "node",
          args: ["-e", `console.log(process.env.${key} ? 'present' : 'absent')`],
          cwd,
        });
        assert.equal(result.exitCode, 0);
        assert.match(result.stdout, /absent/);
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    });
  });

  it("supports stdin input", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "cat",
        args: [],
        cwd,
        stdin: "test input\n",
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /test input/);
    });
  });
});

describe("createSandboxRunner", () => {
  it("creates appropriate runner based on config", async () => {
    const runner = await createSandboxRunner({ enabled: true, type: "node" });
    assert.equal(runner.type, "node");
    await runner.cleanup();
  });

  it("creates disabled runner when sandbox is off", async () => {
    const runner = await createSandboxRunner({ enabled: false });
    assert.equal(runner.type, "none");
    await runner.cleanup();
  });

  it("persists an auto-mode probe cache under AGENT_DATA_DIR", async () => {
    await withTempDir(async (dir) => {
      const prevDataDir = process.env.AGENT_DATA_DIR;
      const prevType = process.env.MINI_AGENT_SANDBOX_TYPE;
      const prevCache = process.env.MINI_AGENT_SANDBOX_PROBE_CACHE;
      process.env.AGENT_DATA_DIR = dir;
      delete process.env.MINI_AGENT_SANDBOX_TYPE;
      delete process.env.MINI_AGENT_SANDBOX_PROBE_CACHE;
      try {
        const runner = await createSandboxRunner({ enabled: true });
        assert.ok(["docker", "node", "none"].includes(runner.type));
        const cacheFile = path.join(dir, "sandbox-probe-cache.json");
        const exists = await stat(cacheFile).then(() => true, () => false);
        assert.ok(exists, "auto mode should write the probe cache file");
      } finally {
        if (prevDataDir === undefined) delete process.env.AGENT_DATA_DIR;
        else process.env.AGENT_DATA_DIR = prevDataDir;
        if (prevType === undefined) delete process.env.MINI_AGENT_SANDBOX_TYPE;
        else process.env.MINI_AGENT_SANDBOX_TYPE = prevType;
        if (prevCache === undefined) delete process.env.MINI_AGENT_SANDBOX_PROBE_CACHE;
        else process.env.MINI_AGENT_SANDBOX_PROBE_CACHE = prevCache;
      }
    });
  });
});

describe("sandbox integration", () => {
  it("node runner executes but workspace tools handle path validation", async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, "test.txt"), "safe content", "utf8");

      const runner = new NodeSandboxRunner();
      const result = await runner.execute({
        command: "cat",
        args: ["test.txt"],
        cwd,
      });
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /safe content/);
    });
  });

  it("isolates processes", async () => {
    await withTempDir(async (cwd) => {
      const runner = new NodeSandboxRunner();
      const result1 = await runner.execute({
        command: "node",
        args: ["-e", "console.log(process.pid)"],
        cwd,
      });
      const result2 = await runner.execute({
        command: "node",
        args: ["-e", "console.log(process.pid)"],
        cwd,
      });
      assert.equal(result1.exitCode, 0);
      assert.equal(result2.exitCode, 0);
      assert.notEqual(result1.stdout.trim(), result2.stdout.trim());
    });
  });
});

describe("bash tool sandbox integration", () => {
  it("falls back to direct spawn when no sandbox is configured", async () => {
    const { createBashTool } = await import("../src/tools/bash.ts");
    const tmpDir = await mkdtemp(path.join(tmpdir(), "mini-agent-bash-"));
    try {
      const tool = createBashTool(tmpDir);
      const result = await tool.execute({ command: "echo hello" });
      assert.ok(!result.isError);
      assert.match(contentAsString(result.content), /hello/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes through node sandbox runner when configured", async () => {
    const { createBashTool } = await import("../src/tools/bash.ts");
    const { NodeSandboxRunner } = await import("../src/sandbox/index.ts");
    const tmpDir = await mkdtemp(path.join(tmpdir(), "mini-agent-sandbox-"));
    try {
      const runner = new NodeSandboxRunner();
      const tool = createBashTool(tmpDir, { runner, config: { enabled: true, type: "node" } });
      const result = await tool.execute({ command: "echo sandboxed" });
      assert.ok(!result.isError);
      assert.match(contentAsString(result.content), /sandboxed/);
      // Verify network isolation
      const netResult = await tool.execute({ command: "curl -s --max-time 2 https://example.com || echo unreachable", timeout: 5 });
      assert.ok(contentAsString(netResult.content).includes("unreachable") || netResult.isError);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns error when sandbox execution fails", async () => {
    const { createBashTool } = await import("../src/tools/bash.ts");
    const tmpDir = await mkdtemp(path.join(tmpdir(), "mini-agent-bash-"));
    try {
      const tool = createBashTool(tmpDir);
      const result = await tool.execute({ command: "nonexistent_command_xyz" });
      assert.ok(result.isError);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
