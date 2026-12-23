import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPlanDocument } from "../src/plan/document.ts";
import { formatPlanDocumentPreview } from "../src/plan/format.ts";

describe("plan requirement metadata", () => {
  it("stores and previews spec progress", () => {
    const doc = createPlanDocument({
      prompt: "ship it",
      rawMarkdown: "## 验收标准\n- [ ] writes src/a.ts",
      cwd: "/tmp/ws",
      requirement: {
        task: "ship it",
        criteria: ["writes src/a.ts"],
        round: 1,
        maxRounds: 2,
        phase: "running",
      },
    });
    assert.equal(doc.requirement?.phase, "running");
    assert.match(
      formatPlanDocumentPreview(doc),
      /requirement:[\s\S]*phase:\s+running/,
    );
  });

  it("previews round budget and criteria count", () => {
    const doc = createPlanDocument({
      prompt: "ship it",
      rawMarkdown: "## 验收标准\n- [ ] a\n- [ ] b",
      cwd: "/tmp/ws",
      requirement: {
        task: "ship it",
        criteria: ["a", "b"],
        round: 2,
        maxRounds: 2,
        phase: "gap-report",
      },
    });
    const preview = formatPlanDocumentPreview(doc);
    assert.match(preview, /round:\s+2\/2/);
    assert.match(preview, /criteria:\s+2/);
  });

  it("omits the requirement block when no spec ran", () => {
    const doc = createPlanDocument({
      prompt: "plain plan",
      rawMarkdown: "1. do it",
      cwd: "/tmp/ws",
    });
    assert.equal(doc.requirement, undefined);
    assert.doesNotMatch(formatPlanDocumentPreview(doc), /requirement:/);
  });

  it("resets the repair-round reservation when a requirement is carried into a fresh document", () => {
    const doc = createPlanDocument({
      prompt: "ship it",
      rawMarkdown: "## 验收标准\n- [ ] writes src/a.ts",
      cwd: "/tmp/ws",
      requirement: {
        task: "ship it",
        criteria: ["writes src/a.ts"],
        round: 3,
        maxRounds: 2,
        phase: "gap-report",
        repairUsed: true,
      },
    });
    // A new spec document is a fresh lifecycle: the one post-budget repair
    // round of the previous lifecycle must not leak into it.
    assert.equal(doc.requirement?.repairUsed, false, "the carried repairUsed is reset");
    assert.equal(doc.requirement?.phase, "gap-report", "the rest of the state is preserved");
  });

  it("survives a store round-trip", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { savePlanDocument, loadPlanDocument, clearPlanDocument } = await import(
      "../src/plan/store.ts"
    );
    const cwd = await mkdtemp(path.join(tmpdir(), "spec-doc-"));
    try {
      const doc = await savePlanDocument(cwd, createPlanDocument({
        prompt: "ship it",
        rawMarkdown: "## 验收标准\n- [ ] writes src/a.ts",
        cwd,
        requirement: {
          task: "ship it",
          criteria: ["writes src/a.ts"],
          round: 1,
          maxRounds: 2,
          phase: "running",
        },
      }));
      const loaded = await loadPlanDocument(cwd);
      assert.equal(loaded?.requirement?.phase, "running");
      assert.deepEqual(loaded?.requirement?.criteria, ["writes src/a.ts"]);
      await clearPlanDocument(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
