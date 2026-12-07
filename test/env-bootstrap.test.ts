// Regression: `.env` must be visible to env reads that happen at module scope.
//
// The TUI resolves its layout (and the early input capture checks it) while
// `ink-main` is still being imported. `.env` used to be loaded only from
// `loadLlmConfigFromEnv()`, which runs much later, so
// `MINI_AGENT_TUI_LAYOUT=alternate` in `.env` was silently ignored and the TUI
// always started in the default document flow.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDotEnvFile } from "../src/env-file.ts";
import { resolveTuiLayoutMode } from "../src/tui/layout-mode.ts";

function writeEnvFile(contents: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mini-agent-env-"));
  const file = path.join(dir, ".env");
  writeFileSync(file, contents, "utf8");
  return file;
}

describe("loadDotEnvFile", () => {
  it("makes MINI_AGENT_TUI_LAYOUT visible to the layout resolver", () => {
    const previous = process.env.MINI_AGENT_TUI_LAYOUT;
    delete process.env.MINI_AGENT_TUI_LAYOUT;
    try {
      assert.equal(resolveTuiLayoutMode(), "document", "unset before the load");
      loadDotEnvFile(writeEnvFile("MINI_AGENT_TUI_LAYOUT=alternate\n"));
      assert.equal(resolveTuiLayoutMode(), "alternate", "visible after the load");
    } finally {
      if (previous === undefined) delete process.env.MINI_AGENT_TUI_LAYOUT;
      else process.env.MINI_AGENT_TUI_LAYOUT = previous;
    }
  });

  it("never overrides an already-exported value", () => {
    const previous = process.env.MINI_AGENT_TUI_LAYOUT;
    process.env.MINI_AGENT_TUI_LAYOUT = "inline";
    try {
      loadDotEnvFile(writeEnvFile("MINI_AGENT_TUI_LAYOUT=alternate\n"));
      assert.equal(resolveTuiLayoutMode(), "inline", "the shell export wins");
    } finally {
      if (previous === undefined) delete process.env.MINI_AGENT_TUI_LAYOUT;
      else process.env.MINI_AGENT_TUI_LAYOUT = previous;
    }
  });

  it("handles quotes, comments and blank lines", () => {
    const previous = process.env.MINI_AGENT_TEST_QUOTED;
    delete process.env.MINI_AGENT_TEST_QUOTED;
    try {
      loadDotEnvFile(writeEnvFile(
        "# comment\n\nMINI_AGENT_TEST_QUOTED='a b'\nOTHER_KEY=value\n",
      ));
      assert.equal(process.env.MINI_AGENT_TEST_QUOTED, "a b");
    } finally {
      if (previous === undefined) delete process.env.MINI_AGENT_TEST_QUOTED;
      else process.env.MINI_AGENT_TEST_QUOTED = previous;
    }
  });

  it("is a no-op for a missing file", () => {
    assert.doesNotThrow(() => loadDotEnvFile("/nonexistent/mini-agent/.env"));
  });
});
