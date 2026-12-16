import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm as removeFs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { createAutoCheckpointer } from "../src/loop/auto-checkpoint.ts";
import { ToolPolicyError } from "../src/runtime/policy-types.ts";
import { ToolExecutionBroker, type ToolExecutionAuditEvent } from "../src/runtime/tool-execution-broker.ts";
import type { Tool } from "../src/tools/types.ts";

const execFileAsync = promisify(execFile);
/** Checkpoint git helpers can still hold `.git` files while teardown starts. */
const rm = (
  target: string,
  options: { recursive?: boolean; force?: boolean } = {},
): Promise<void> => removeFs(target, {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 50,
  ...options,
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "mini-agent", GIT_AUTHOR_EMAIL: "mini-agent@example.invalid", GIT_COMMITTER_NAME: "mini-agent", GIT_COMMITTER_EMAIL: "mini-agent@example.invalid" },
  });
}

async function createRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-auto-checkpoint-"));
  await git(root, "init", "-q");
  await git(root, "config", "core.autocrlf", "false");
  await writeFile(path.join(root, "tracked.txt"), "base\n", "utf8");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-qm", "initial");
  return root;
}

function writeTool(onRun: () => void): Tool {
  return {
    name: "write",
    description: "write",
    parameters: { type: "object" },
    execute: async () => {
      onRun();
      return { content: "written" };
    },
  };
}

describe("createAutoCheckpointer", () => {
  it("fails the write when git_checkpoint is not in allowedTools", async () => {
    const root = await createRepo();
    try {
      const runtime = { allowedTools: ["write"] };
      const broker = new ToolExecutionBroker();
      const checkpoint = createAutoCheckpointer({ enabled: true, workspace: root, broker, runtimeContext: runtime });
      let runs = 0;
      const tool = writeTool(() => {
        runs += 1;
      });
      await assert.rejects(
        () => broker.execute(tool, {}, { ...runtime, beforeExecute: () => checkpoint(tool) }),
        (error: unknown) => error instanceof ToolPolicyError,
      );
      assert.equal(runs, 0, "the write must not run without its checkpoint");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("takes one checkpoint before the first write of a run", async () => {
    const root = await createRepo();
    try {
      const runtime = { allowedTools: ["*"] };
      const events: ToolExecutionAuditEvent[] = [];
      const onAudit = (event: ToolExecutionAuditEvent) => {
        events.push(event);
      };
      const broker = new ToolExecutionBroker();
      const checkpoint = createAutoCheckpointer({ enabled: true, workspace: root, broker, runtimeContext: runtime, onAudit });
      let runs = 0;
      const tool = writeTool(() => {
        runs += 1;
      });
      await broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      await broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      assert.equal(runs, 2);
      const completed = events.filter((event) => event.toolName === "git_checkpoint" && event.type === "completed");
      assert.equal(completed.length, 1, "only the first write of a run should checkpoint");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries the checkpoint after a failed attempt instead of skipping it", async () => {
    const root = await createRepo();
    try {
      const runtime: { allowedTools: string[] } = { allowedTools: ["write"] };
      const events: ToolExecutionAuditEvent[] = [];
      const onAudit = (event: ToolExecutionAuditEvent) => {
        events.push(event);
      };
      const broker = new ToolExecutionBroker();
      const checkpoint = createAutoCheckpointer({ enabled: true, workspace: root, broker, runtimeContext: runtime, onAudit });
      let runs = 0;
      const tool = writeTool(() => {
        runs += 1;
      });
      await assert.rejects(
        () => broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) }),
        (error: unknown) => error instanceof ToolPolicyError,
      );
      assert.equal(runs, 0, "the first write must not run without its checkpoint");

      runtime.allowedTools = ["*"];
      await broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      assert.equal(runs, 1);
      const completed = events.filter((event) => event.toolName === "git_checkpoint" && event.type === "completed");
      assert.equal(completed.length, 1, "the next write should take the checkpoint the failed attempt missed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("makes a concurrent write wait for the checkpoint already in flight", async () => {
    const root = await createRepo();
    try {
      const runtime = { allowedTools: ["*"] };
      const events: ToolExecutionAuditEvent[] = [];
      const onAudit = (event: ToolExecutionAuditEvent) => {
        events.push(event);
      };
      const broker = new ToolExecutionBroker();
      const checkpoint = createAutoCheckpointer({ enabled: true, workspace: root, broker, runtimeContext: runtime, onAudit });
      const tool = writeTool(() => {});
      const first = broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      const second = broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      await second;
      const completed = events.filter((event) => event.toolName === "git_checkpoint" && event.type === "completed");
      assert.equal(completed.length, 1, "the second write must not run before the snapshot completes");
      await first;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does nothing when disabled", async () => {
    const root = await createRepo();
    try {
      const runtime = { allowedTools: ["*"] };
      const events: ToolExecutionAuditEvent[] = [];
      const onAudit = (event: ToolExecutionAuditEvent) => {
        events.push(event);
      };
      const broker = new ToolExecutionBroker();
      const checkpoint = createAutoCheckpointer({ enabled: false, workspace: root, broker, runtimeContext: runtime, onAudit });
      const tool = writeTool(() => {});
      await broker.execute(tool, {}, { ...runtime, onAudit, beforeExecute: () => checkpoint(tool) });
      assert.equal(events.some((event) => event.toolName === "git_checkpoint"), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
