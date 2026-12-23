import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAllTools, createDefaultTools, type ToolName } from "../src/tools/index.ts";
import { buildSystemPrompt } from "../src/loop/prompt.ts";
import { EXPLORATION_TOOL_NAMES } from "../src/subagent/auto.ts";
import { appendWorkspaceSnapshot } from "../src/tui/system-prompt.ts";

describe("agy-fast integration contracts", () => {
  it("registers efficiency tools in all/default tool sets", () => {
    const all = new Set(createAllTools(process.cwd()).map((tool) => tool.name));
    for (const name of ["batch_search", "apply_edits", "read_spill", "quick_outline", "workspace_snapshot"] satisfies ToolName[]) {
      assert.equal(all.has(name), true, `${name} missing from createAllTools`);
    }
    const defaults = new Set(createDefaultTools(process.cwd()).map((tool) => tool.name));
    for (const name of ["batch_search", "apply_edits", "read_spill", "quick_outline"]) {
      assert.equal(defaults.has(name), true, `${name} missing from defaults`);
    }
  });

  it("only advertises batch tools when capabilities are present", () => {
    const plain = buildSystemPrompt("bypass");
    assert.doesNotMatch(plain, /batch_search/);
    assert.doesNotMatch(plain, /apply_edits/);
    const enabled = buildSystemPrompt("bypass", undefined, undefined, {
      batchSearch: true,
      applyEdits: true,
      quickOutline: true,
    });
    assert.match(enabled, /batch_search/);
    assert.match(enabled, /apply_edits/);
    assert.match(enabled, /quick_outline/);
    assert.match(enabled, /files_with_matches\/count/);
  });

  it("counts batch_search and quick_outline as direct exploration", () => {
    assert.equal(EXPLORATION_TOOL_NAMES.has("batch_search"), true);
    assert.equal(EXPLORATION_TOOL_NAMES.has("quick_outline"), true);
  });

  it("appends a persisted snapshot section to a rebuilt system prompt", () => {
    const prompt = appendWorkspaceSnapshot("base prompt", {
      generatedAt: 1_700_000_000_000,
      content: "git: main abc1234\nREADME.md\n",
    });
    assert.match(prompt, /### Workspace Snapshot/);
    assert.match(prompt, /git: main abc1234/);
    assert.match(prompt, /Read current files before editing/);
  });
});
