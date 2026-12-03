import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  applyPhaseGuard,
  isReadOnlyTool,
  phaseAllowsModeRequest,
  phaseForcedMode,
} from "../../src/plan/guard.ts";
import type { Tool } from "../../src/tools/types.ts";
import type { SessionPhase } from "../../src/plan/types.ts";

function makeTool(name: string, opts: { readOnly?: boolean; mcp?: boolean } = {}): Tool {
  return {
    name,
    description: `tool ${name}`,
    source: opts.mcp ? { kind: "mcp", serverId: "srv", toolName: name } : { kind: "local" },
    annotations: { readOnlyHint: opts.readOnly ?? false },
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: "ok" };
    },
  };
}

describe("isReadOnlyTool", () => {
  test("local tool with readOnlyHint true is read-only", () => {
    assert.equal(isReadOnlyTool(makeTool("read", { readOnly: true })), true);
  });

  test("local tool without readOnlyHint is not read-only", () => {
    assert.equal(isReadOnlyTool(makeTool("write")), false);
  });

  test("MCP tools are never read-only regardless of their hints", () => {
    assert.equal(isReadOnlyTool(makeTool("mcp_thing", { readOnly: true, mcp: true })), false);
  });
});

describe("phaseForcedMode", () => {
  test("planning and review force plan mode", () => {
    assert.equal(phaseForcedMode("planning"), "plan");
    assert.equal(phaseForcedMode("review"), "plan");
  });

  test("acting forces bypass", () => {
    assert.equal(phaseForcedMode("acting"), "bypass");
  });

  test("terminal phases and no phase force nothing", () => {
    assert.equal(phaseForcedMode("completed"), undefined);
    assert.equal(phaseForcedMode("cancelled"), undefined);
    assert.equal(phaseForcedMode("failed"), undefined);
    assert.equal(phaseForcedMode(undefined), undefined);
  });
});

describe("phaseAllowsModeRequest", () => {
  test("rejected during planning and review", () => {
    assert.equal(phaseAllowsModeRequest("planning"), false);
    assert.equal(phaseAllowsModeRequest("review"), false);
  });

  test("allowed in acting, terminal phases, and without a phase", () => {
    assert.equal(phaseAllowsModeRequest("acting"), true);
    assert.equal(phaseAllowsModeRequest("completed"), true);
    assert.equal(phaseAllowsModeRequest(undefined), true);
  });
});

describe("applyPhaseGuard", () => {
  const readOnly = makeTool("read", { readOnly: true });
  const grep = makeTool("grep", { readOnly: true });
  const write = makeTool("write");
  const bash = makeTool("bash");
  const modeRequest = makeTool("request_permission_mode", { readOnly: true });
  const tools = [readOnly, grep, write, bash, modeRequest];

  test("planning: forces plan mode and filters to read-only tools", () => {
    const result = applyPhaseGuard("planning" as SessionPhase, "bypass", tools);
    assert.equal(result.mode, "plan");
    assert.deepEqual(result.tools.map((t) => t.name).sort(), ["grep", "read", "request_permission_mode"]);
    // mode-request filtering happens separately in the loop tool assembly.
  });

  test("review: same as planning even when caller requested bypass", () => {
    const result = applyPhaseGuard("review" as SessionPhase, "bypass", tools);
    assert.equal(result.mode, "plan");
    assert.equal(result.tools.some((t) => t.name === "write"), false);
  });

  test("acting: forces bypass with all tools", () => {
    const result = applyPhaseGuard("acting" as SessionPhase, "plan", tools);
    assert.equal(result.mode, "bypass");
    assert.equal(result.tools.length, tools.length);
  });

  test("no phase: respects the caller's mode and tools", () => {
    const result = applyPhaseGuard(undefined, "plan", tools);
    assert.equal(result.mode, "plan");
    assert.equal(result.tools.length, tools.length);
  });

  test("terminal phase: respects the caller's mode", () => {
    const result = applyPhaseGuard("completed" as SessionPhase, "bypass", tools);
    assert.equal(result.mode, "bypass");
  });
});
