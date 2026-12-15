import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  expandKnownPromptCommand,
  loadPromptCommandsForCwd,
} from "../src/tui/prompt-commands.ts";
import { parseRequirementCommand } from "../src/tui/requirement-commands.ts";
import { expandAtRefsText } from "../src/at-refs.ts";
import { KNOWN_SLASH_COMMAND_NAMES } from "../src/tui/slash-commands.ts";

describe("/specdev prompt shortcut with @file references", () => {
  it("expands the file inside the requirement before clarification prompt is built", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "mini-agent-specdev-shortcut-"));
    try {
      const commandsDir = path.join(cwd, ".mini-agent", "commands");
      await writeFile(path.join(cwd, "requirement.md"), "Build the cache layer with tests.", "utf8");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(commandsDir, { recursive: true });
      await writeFile(
        path.join(commandsDir, "specdev.md"),
        "---\ndescription: Requirement shortcut\n---\n/specdev $ARGUMENTS\n",
        "utf8",
      );

      const commands = await loadPromptCommandsForCwd(cwd);
      const expansion = await expandKnownPromptCommand(
        commands,
        "/specdev implement @requirement.md",
        cwd,
        KNOWN_SLASH_COMMAND_NAMES,
      );
      // Built-in /specdev must keep priority over a same-named template.
      assert.equal(expansion, null);

      const parsed = parseRequirementCommand("/specdev implement @requirement.md");
      assert.ok(parsed && parsed.kind === "spec");
      const expanded = await expandAtRefsText(parsed.prompt, cwd);
      assert.match(expanded, /Build the cache layer with tests\./);
      assert.match(expanded, /SPEC MODE/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
