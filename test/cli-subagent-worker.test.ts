import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  readCliSubagentWorkerOptions,
  subagentAutoWakeEnabled,
  subagentWakePrompt,
  SUBAGENT_WORKER_OPTIONS_ENV,
} from "../src/cli/subagent-worker.ts";
import type { CliSubagentWorkerOptions, CliSubagentWorkerRuntimeOptions } from "../src/cli/subagent-worker.ts";
import type { SubagentTaskRecord } from "../src/subagent/task-registry.ts";
import { launchDetachedSubagentBatchWorker } from "../src/subagent/worker-host.ts";
import {
  restoreSubagentParentRuntime,
  withSubagentParentRuntime,
  withWorkerRecordAgentPath,
} from "../src/subagent/runtime-context.ts";
import { formatCompletionPromptForDisplay } from "../src/tui/subagent-prompts.ts";

function workerOptionsEnv(value: unknown): NodeJS.ProcessEnv {
  return { [SUBAGENT_WORKER_OPTIONS_ENV]: JSON.stringify(value) };
}

describe("CLI detached sub-agent worker helpers", () => {
  it("reports preflight failure to the parent before treating a batch worker as started", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-cli-worker-startup-"));
    const workerPath = join(workspace, "worker.mjs");
    const workerPids: Array<number | undefined> = [];
    try {
      await writeFile(workerPath, [
        'process.once("message", (message) => {',
        '  if (message !== "start") process.exit(2);',
        '  process.send({ type: "startup-error", message: "invalid worker options" }, () => process.exit(1));',
        '});',
      ].join("\n"));

      await assert.rejects(launchDetachedSubagentBatchWorker({
        entryPoint: workerPath,
        cwd: workspace,
        execArgv: [],
        env: process.env,
        jobId: "saj_test",
        setWorkerPid: async (pid) => { workerPids.push(pid); },
      }), /failed during initialization: invalid worker options/);
      assert.equal(workerPids.length, 2);
      assert.equal(workerPids[0] !== undefined, true);
      assert.equal(workerPids[1], undefined, "a failed startup must clear its persisted worker PID");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("reads validated worker options from the handoff environment", () => {
    const options = {
      tools: ["read", "bash"],
      excludeTools: ["web_search"],
      allowMcpTools: true,
      mcpAllowlist: ["filesystem"],
      mode: "bypass",
      sandboxConfig: null,
    };
    assert.deepEqual(readCliSubagentWorkerOptions({
      [SUBAGENT_WORKER_OPTIONS_ENV]: JSON.stringify(options),
    }), options);
    const sandboxedOptions = {
      ...options,
      sandboxConfig: {
        enabled: true,
        type: "auto",
        allowNetwork: false,
        cpuLimit: 1,
        memoryLimit: "512m",
        timeout: 30_000,
      },
    };
    assert.deepEqual(readCliSubagentWorkerOptions(workerOptionsEnv(sandboxedOptions)), sandboxedOptions);
    assert.equal(readCliSubagentWorkerOptions({}), undefined);
  });

  it("keeps the historical CLI option type broad while workers remain headless", () => {
    const publicOptions: CliSubagentWorkerOptions = {
      allowMcpTools: false,
      mcpAllowlist: [],
      mode: "ask",
      sandboxConfig: null,
    };
    assert.equal(publicOptions.mode, "ask");

    const headlessMode: CliSubagentWorkerRuntimeOptions["mode"] = "bypass";
    assert.equal(headlessMode, "bypass");
    assert.throws(
      () => readCliSubagentWorkerOptions(workerOptionsEnv({ ...publicOptions, mode: "ask" })),
      /Detached sub-agent worker options are invalid/,
    );
  });

  it("rejects non-object JSON handoffs and missing or malformed sandbox config", () => {
    for (const value of [null, [], "options", 1, true]) {
      assert.throws(
        () => readCliSubagentWorkerOptions(workerOptionsEnv(value)),
        /Detached sub-agent worker options are invalid/,
        `should reject ${JSON.stringify(value)}`,
      );
    }

    const options = {
      tools: ["read"],
      allowMcpTools: false,
      mcpAllowlist: [],
      mode: "plan",
      sandboxConfig: null,
    };
    const { sandboxConfig: _sandboxConfig, ...missingSandboxConfig } = options;
    assert.throws(
      () => readCliSubagentWorkerOptions(workerOptionsEnv(missingSandboxConfig)),
      /Detached sub-agent worker options are invalid/,
    );
    assert.throws(
      () => readCliSubagentWorkerOptions(workerOptionsEnv({ ...options, sandboxConfig: {} })),
      /Detached sub-agent worker options are invalid/,
    );
    assert.throws(
      () => readCliSubagentWorkerOptions(workerOptionsEnv({
        ...options,
        sandboxConfig: { enabled: true, type: "unknown" },
      })),
      /Detached sub-agent worker options are invalid/,
    );
  });

  it("rejects tool selections that are not valid ToolName values", () => {
    const options = {
      allowMcpTools: false,
      mcpAllowlist: [],
      mode: "plan",
      sandboxConfig: null,
    };
    for (const invalid of [
      { ...options, tools: ["not_a_tool"] },
      { ...options, excludeTools: ["not_a_tool"] },
      { ...options, tools: ["read", 1] },
      { ...options, excludeTools: [null] },
    ]) {
      assert.throws(
        () => readCliSubagentWorkerOptions(workerOptionsEnv(invalid)),
        /Detached sub-agent worker options are invalid/,
      );
    }
  });

  it("keeps auto-wake enabled unless explicitly disabled", () => {
    assert.equal(subagentAutoWakeEnabled({}), true);
    for (const value of ["0", "false", "off", " OFF "]) {
      assert.equal(subagentAutoWakeEnabled({ MINI_AGENT_AUTO_WAKE: value }), false, value);
    }
  });

  it("escapes untrusted task, output, and worktree markup and caps the output", () => {
    const record = {
      taskId: "sub_test",
      task: "review <input & output>",
      result: `<unsafe & text>${"x".repeat(4_001)}`,
      status: "completed",
      partial: false,
      worktreePath: "/tmp/<isolated&worktree>",
      worktreeBranch: "codex/<task&branch>",
    } as unknown as SubagentTaskRecord;
    const prompt = subagentWakePrompt(record);
    assert.match(prompt, /review &lt;input &amp; output&gt;/);
    assert.match(prompt, /\/tmp\/&lt;isolated&amp;worktree&gt;/);
    assert.match(prompt, /codex\/&lt;task&amp;branch&gt;/);
    assert.match(prompt, /\[Output truncated\]/);
    assert.match(prompt, /&lt;unsafe &amp; text&gt;/);
    assert.doesNotMatch(prompt, /<unsafe/);
  });

  it("projects a detached worker wake into a compact TUI display", () => {
    const record = {
      taskId: "sub_12345678-1234-1234-1234-123456789abc",
      task: "review <input>",
      result: "finished <output>",
      status: "completed",
      partial: false,
      worktreePath: "/tmp/worktree",
      worktreeBranch: "agent/review",
    } as unknown as SubagentTaskRecord;

    assert.equal(
      formatCompletionPromptForDisplay(subagentWakePrompt(record)),
      "Background sub-agent completed · review <input> · sub_12345678-1234… — finished <output> · worktree agent/review",
    );
  });

  it("round-trips safe parent runtime fields through detached worker options", () => {
    const options = {
      tools: ["read"],
      allowMcpTools: false,
      mcpAllowlist: [],
      mode: "bypass",
      sandboxConfig: null,
      parentRuntime: {
        agentPath: "/root/lead",
        skillNames: ["repo-review"],
        thinkingMode: "adaptive",
        maxThinkingEscalations: 3,
        context: { reserveTokens: 1200, keepRecentMessages: 4 },
        executionContext: {
          sessionId: "session-a",
          workspaceId: "/work",
          cwd: "/work",
          sandboxMode: "preferred",
          network: "none",
        },
      },
    };
    const read = readCliSubagentWorkerOptions(workerOptionsEnv(options));
    assert.deepEqual(restoreSubagentParentRuntime(read), options.parentRuntime);

    const injected = withSubagentParentRuntime({
      mode: "bypass",
      parentRuntime: options.parentRuntime,
    }, { agentPath: "/root/other", thinkingMode: "fixed" });
    assert.deepEqual(injected.parentRuntime, options.parentRuntime, "an existing snapshot must not be overwritten");

    const created = withSubagentParentRuntime(
      { mode: "bypass" },
      {
        agentPath: "/root/lead",
        skillNames: ["skill-a"],
        thinkingMode: "fixed",
        history: [{ role: "user", content: "not persisted" }],
        llm: { provider: "x", model: "y" } as never,
      },
    );
    assert.deepEqual(created.parentRuntime, {
      agentPath: "/root/lead",
      skillNames: ["skill-a"],
      thinkingMode: "fixed",
    });
  });

  it("rejects invalid parent runtime snapshots and restores workerRecord agentPath", () => {
    for (const [parentRuntime, pattern] of [
      [{ agentPath: "/tmp/evil" }, /agentPath/],
      [{ agentPath: "/root/../evil" }, /agentPath/],
      [{ thinkingMode: "creative" }, /thinkingMode/],
      [{ maxThinkingEscalations: -1 }, /maxThinkingEscalations/],
      [{ context: { reserveTokens: -5 } }, /reserveTokens/],
      [{ executionContext: { sandboxMode: "unsafe" } }, /sandboxMode/],
    ] as const) {
      assert.throws(
        () => restoreSubagentParentRuntime({ parentRuntime }),
        pattern,
        `should reject ${JSON.stringify(parentRuntime)}`,
      );
    }
    assert.throws(
      () => withWorkerRecordAgentPath(undefined, "/root/../evil"),
      /agentPath/,
    );

    const restored = restoreSubagentParentRuntime({
      parentRuntime: { skillNames: ["review"], thinkingMode: "adaptive" },
    });
    const runtime = withWorkerRecordAgentPath(restored, "/root/lead/scan_api");
    assert.deepEqual(runtime, {
      skillNames: ["review"],
      thinkingMode: "adaptive",
      agentPath: "/root/lead/scan_api",
    });
    assert.equal(withWorkerRecordAgentPath(restored, undefined), restored);
  });
});
