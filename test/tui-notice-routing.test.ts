import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isNoticeUndeliverable } from "../src/tui/features/diagnostics/routing.ts";

const base = {
  noticeAgentId: "main",
  knownAgentIds: ["main", "agent-2"],
  activeAgentId: "main",
  dashboardOpen: false,
};

describe("diagnostics notice routing", () => {
  it("delivers to the visible owner", () => {
    assert.equal(isNoticeUndeliverable(base), false);
  });

  it("drops a notice whose owner was removed", () => {
    assert.equal(isNoticeUndeliverable({ ...base, knownAgentIds: ["agent-2"] }), true);
  });

  it("drops a stale notice after a session switch", () => {
    assert.equal(isNoticeUndeliverable({ ...base, activeAgentId: "agent-2" }), true);
  });

  it("keeps a notice while the dashboard owns the screen", () => {
    // The user may still return to the owner, so it must not be dropped yet.
    assert.equal(isNoticeUndeliverable({ ...base, dashboardOpen: true, activeAgentId: "agent-2" }), false);
  });

  it("keeps a notice for a launching owner", () => {
    assert.equal(isNoticeUndeliverable({ ...base, knownAgentIds: ["main"] }), false);
  });
});
