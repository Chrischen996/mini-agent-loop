import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  expandKnownPromptCommand,
  expandPromptCommand,
  loadPromptCommands,
  matchPromptCommand,
  promptCommandDefs,
  type PromptCommand,
} from "../src/tui/prompt-commands.ts";

function makeCommand(name: string, body: string, description = ""): PromptCommand {
  return { name, body, description: description || `Custom prompt from ${name}.md` };
}

describe("prompt-commands", () => {
  it("parses command lines and skips built-in names", () => {
    const commands = [makeCommand("review", "review $ARGUMENTS")];
    const hit = matchPromptCommand(commands, "/review src/a.ts");
    assert.equal(hit?.command.name, "review");
    assert.equal(hit?.args, "src/a.ts");
    assert.equal(matchPromptCommand(commands, "/review")?.args, "");
    assert.equal(matchPromptCommand(commands, "review src/a.ts"), null);
    assert.equal(matchPromptCommand(commands, "/other"), null);
  });

  it("expands $ARGUMENTS and positional args", async () => {
    const command = makeCommand("fmt", "run $1 on $2 with $ARGUMENTS");
    const expanded = await expandPromptCommand(command, "ts src", "/tmp");
    assert.equal(expanded.prompt, "run ts on src with ts src");
    assert.deepEqual(expanded.args, ["ts", "src"]);
  });

  it("expands ${BASH:cmd} directives and tolerates failures", async () => {
    const command = makeCommand("env", "cwd=${BASH:pwd}");
    const expanded = await expandPromptCommand(command, "", process.cwd());
    assert.equal(expanded.prompt, `cwd=${process.cwd()}`);

    const failing = makeCommand("bad", "x=${BASH:exit 3}");
    const failed = await expandPromptCommand(failing, "", process.cwd());
    assert.match(failed.prompt, /bash directive failed/);
  });

  it("loads templates from a directory with frontmatter descriptions", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "prompt-commands-"));
    try {
      await writeFile(path.join(dir, "review.md"), "---\ndescription: Review changes\n---\nReview $ARGUMENTS\n");
      await writeFile(path.join(dir, "plain.md"), "Do the plain thing\n");
      await writeFile(path.join(dir, "Bad Name.md"), "ignored\n");
      await mkdir(path.join(dir, "nested"));
      await writeFile(path.join(dir, "notes.txt"), "not a template\n");
      const commands = await loadPromptCommands(dir);
      assert.deepEqual(commands.map((command) => command.name), ["plain", "review"]);
      const review = commands.find((command) => command.name === "review")!;
      assert.equal(review.description, "Review changes");
      assert.deepEqual(promptCommandDefs(commands).map((def) => def.name), ["plain", "review"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns nothing for a missing directory", async () => {
    assert.deepEqual(await loadPromptCommands(path.join(tmpdir(), "definitely-missing-prompt-cmds")), []);
  });

  it("expands a full /name line end to end", async () => {
    const command = makeCommand("check", "check $1 and $2");
    const expanded = await expandKnownPromptCommand([command], "/check a b", "/tmp");
    assert.equal(expanded?.prompt, "check a and b");
    assert.equal(await expandKnownPromptCommand([command], "/missing a b", "/tmp"), null);
  });
});
