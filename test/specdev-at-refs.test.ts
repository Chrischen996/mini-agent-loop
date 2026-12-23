import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseRequirementCommand } from "../src/tui/requirement-commands.ts";
import { expandAtRefsText } from "../src/at-refs.ts";

describe("/specdev with @file references", () => {
  it("keeps expanded file content inside the spec prompt", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "specdev-at-refs-"));
    try {
      const requirementPath = path.join(cwd, "requirement.md");
      await writeFile(requirementPath, "Build the cache layer with tests.", "utf8");
      const parsed = parseRequirementCommand("/specdev implement @requirement.md");
      assert.ok(parsed && parsed.kind === "spec");
      const expandedPrompt = await expandAtRefsText(parsed.prompt, cwd);
      assert.match(expandedPrompt, /Build the cache layer with tests\./);
      assert.match(expandedPrompt, /SPEC MODE/);
      assert.doesNotMatch(expandedPrompt, /@requirement\.md/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("expands a file-first requirement with trailing text", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "specdev-at-refs-file-first-"));
    try {
      await writeFile(path.join(cwd, "1.md"), "Implement dark mode.", "utf8");
      const parsed = parseRequirementCommand("/specdev @1.md 需求补充说明");
      assert.ok(parsed && parsed.kind === "spec");
      assert.equal(parsed.task, "@1.md 需求补充说明");
      const expandedPrompt = await expandAtRefsText(parsed.prompt, cwd);
      assert.match(expandedPrompt, /Implement dark mode\./);
      assert.match(expandedPrompt, /需求补充说明/);
      assert.match(expandedPrompt, /SPEC MODE/);
      assert.doesNotMatch(expandedPrompt, /@1\.md/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("expands a multi-reference requirement into the spec prompt", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "specdev-at-refs-multi-"));
    try {
      await writeFile(path.join(cwd, "feature.md"), "Add email login.", "utf8");
      await writeFile(path.join(cwd, "constraints.md"), "Keep the existing sessions intact.", "utf8");
      const parsed = parseRequirementCommand("/specdev implement @feature.md while following @constraints.md");
      assert.ok(parsed && parsed.kind === "spec");
      const expandedPrompt = await expandAtRefsText(parsed.prompt, cwd);
      assert.match(expandedPrompt, /Add email login\./);
      assert.match(expandedPrompt, /Keep the existing sessions intact\./);
      assert.doesNotMatch(expandedPrompt, /@feature\.md/);
      assert.doesNotMatch(expandedPrompt, /@constraints\.md/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
