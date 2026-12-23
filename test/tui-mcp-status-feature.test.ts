import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatMcpStatus } from "../src/mcp/status.ts";
import type { McpServerStatus, McpServerState } from "../src/mcp/types.ts";

function status(id: string, state: McpServerState, overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return { id, transport: "stdio", required: false, state, toolCount: 0, ...overrides };
}

describe("MCP status segment", () => {
  it("returns undefined when nothing is configured or everything is closed", () => {
    assert.equal(formatMcpStatus([]), undefined);
    assert.equal(formatMcpStatus([status("a", "closed")]), undefined);
    assert.equal(formatMcpStatus([status("a", "disabled")]), undefined);
  });

  it("reports a single connecting server", () => {
    assert.equal(formatMcpStatus([status("a", "connecting")]), "MCP 1 connecting");
  });

  it("reports a single ready server", () => {
    assert.equal(formatMcpStatus([status("a", "ready", { toolCount: 3 })]), "MCP 1 ready");
  });

  it("reports an all-failed set as an error count", () => {
    assert.equal(formatMcpStatus([status("a", "error", { error: "boom" })]), "MCP 1 error");
  });

  it("mixes ready, connecting and failed without losing a category", () => {
    const text = formatMcpStatus([
      status("a", "ready"),
      status("b", "connecting"),
      status("c", "error"),
    ]);
    assert.equal(text, "MCP 1 ready, 1 error");
  });

  it("counts only non-closed servers", () => {
    const text = formatMcpStatus([
      status("a", "ready"),
      status("b", "closed"),
      status("c", "disabled"),
    ]);
    assert.equal(text, "MCP 1 ready");
  });
});
