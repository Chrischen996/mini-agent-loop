import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractFileAcTrigger,
  parseAtRefs,
  promptPlaceholder,
  sanitizeInput,
  shouldAcceptAutocompleteOnEnter,
} from "../src/tui/input-utils.ts";
import { TerminalInputHistory } from "../src/tui/terminal-input-history.ts";
import type { AcMode } from "../src/tui/input-utils.ts";
import type { AutocompleteNavKey } from "../src/tui/autocomplete.ts";
import type { ResumeMessageCandidate } from "../src/tui/session-serialization.ts";
import {
  lineBounds,
  moveToLineEnd,
  moveToLineStart,
  moveWordLeft,
  moveWordRight,
  splitGraphemes,
} from "../src/tui/input-editing.ts";
import {
  inputContainerBorderColor,
  MIN_INPUT_BORDER_WIDTH,
  useClaudeStyleInput,
  usesInputBorder,
} from "../src/tui/input-container.ts";
import { TUI_COLORS as C } from "../src/tui/theme.ts";

const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 25));

function relativeLuminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((index) => {
    const channel = parseInt(value.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

// ── Pure utility stubs (extracted from deleted Ink components/hooks) ────────
function isPasteShortcut(input: string, key?: { ctrl?: boolean; meta?: boolean }): boolean {
  return Boolean((key?.ctrl || key?.meta) && (input === "v" || input === "V" || input === "\u0016"));
}

function shouldExitOnCtrlC(input: string, key: { ctrl?: boolean; shift?: boolean }): boolean {
  return Boolean(key.ctrl && !key.shift && (input === "c" || input === "C"));
}

function createTerminal() {
  const terminalIn = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => terminalIn,
    ref: () => terminalIn,
    unref: () => terminalIn,
  });
  const terminalOut = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 80,
    rows: 24,
  });
  return { terminalIn, terminalOut };
}

describe("TUI input utils", () => {
  it("shows English placeholders for interactive prompt modes", () => {
    assert.equal(promptPlaceholder({ acMode: "multi-agent-model" }), "Enter a model ID (e.g. deepseek/deepseek-v4-flash), or press Enter to use the current model");
    assert.equal(promptPlaceholder({ acMode: "multi-agent-mode" }), "Choose a mode: 1) planner_worker_reviewer  2) agent_turn — enter a number and press Enter");
    assert.equal(promptPlaceholder({ acMode: "multi-agent-roles" }), "Choose a model for each role (0=inherit main model, 1..n=existing profiles, n+1=create new)");
    assert.equal(promptPlaceholder({ acMode: "multi-agent-role-new" }), "New model profile: enter modelId → baseUrl → apiKey");
    assert.equal(promptPlaceholder({ acMode: "multi-agent-task" }), "Describe the task and press Enter to start the multi-agent workflow");
  });

  it("navigates submitted prompts and restores the draft", () => {
    const history = new TerminalInputHistory();
    history.add("first prompt");
    history.add("second prompt");

    assert.equal(history.navigate(-1, ""), "second prompt");
    assert.equal(history.navigate(-1, "second prompt"), "first prompt");
    assert.equal(history.navigate(1, "first prompt"), "second prompt");
    assert.equal(history.navigate(1, "second prompt"), "");
  });

  it("does not treat Ctrl+Shift+C as the exit shortcut", () => {
    assert.equal(shouldExitOnCtrlC("c", { ctrl: true, shift: true }), false);
    assert.equal(shouldExitOnCtrlC("c", { ctrl: true, shift: false }), true);
  });

  it("keeps newlines and tabs while stripping other control characters", () => {
    assert.equal(sanitizeInput("a\nb\tc\u0001d\u0014e\u007Ff"), "a\nb\tcdef");
  });

  it("does not strip Chinese or emoji", () => {
    assert.equal(sanitizeInput("你好😀\n世界"), "你好😀\n世界");
  });

  it("keeps emoji and combining characters as single editable graphemes", () => {
    assert.deepEqual(splitGraphemes("a你😀e\u0301"), ["a", "你", "😀", "e\u0301"]);
    assert.deepEqual(splitGraphemes("A👨‍👩‍👧‍👦B"), ["A", "👨‍👩‍👧‍👦", "B"]);
  });

  it("moves Home and End within the current logical line", () => {
    const parts = splitGraphemes("ab\n你😀z\nxy");
    const middleLineCursor = 5;

    assert.deepEqual(lineBounds(parts, middleLineCursor), { start: 3, end: 6 });
    assert.equal(moveToLineStart(parts, middleLineCursor), 3);
    assert.equal(moveToLineEnd(parts, middleLineCursor), 6);
    assert.equal(moveToLineStart(parts, 7), 7);
    assert.equal(moveToLineEnd(parts, 7), 9);
  });

  it("moves between whitespace-delimited words without splitting graphemes", () => {
    const parts = splitGraphemes("one  你😀-two\nthree");

    assert.equal(moveWordRight(parts, 0), 5);
    assert.equal(moveWordRight(parts, 5), 12);
    assert.equal(moveWordRight(parts, 12), parts.length);
    assert.equal(moveWordLeft(parts, parts.length), 12);
    assert.equal(moveWordLeft(parts, 12), 5);
    assert.equal(moveWordLeft(parts, 5), 0);
  });

  it("enables the Claude-style input by default unless explicitly disabled", () => {
    assert.equal(useClaudeStyleInput({}), true);
    assert.equal(useClaudeStyleInput({ TUI_CLAUDE_STYLE_INPUT: "1" }), true);
    assert.equal(useClaudeStyleInput({ TUI_CLAUDE_STYLE_INPUT: "true" }), true);
    assert.equal(useClaudeStyleInput({ TUI_CLAUDE_STYLE_INPUT: "0" }), false);
  });

  it("uses semantic input border colors with urgent states first", () => {
    assert.equal(inputContainerBorderColor({ permissionMode: "plan", busy: false, pendingPermission: false }), C.planMode);
    assert.equal(inputContainerBorderColor({ permissionMode: "bypass", busy: true, pendingPermission: false }), C.running);
    assert.equal(inputContainerBorderColor({ permissionMode: "plan", busy: true, pendingPermission: true }), C.error);
    assert.equal(inputContainerBorderColor({ permissionMode: "bypass", busy: false, pendingPermission: false }), C.inputBorder);
  });

  it("keeps the input border readable against a dark terminal background", () => {
    // The idle border must stay clearly visible; `C.border` was too dim.
    assert.notEqual(C.inputBorder, C.border);
    assert.ok(relativeLuminance(C.inputBorder) > relativeLuminance(C.border));
    assert.ok(contrastRatio(C.inputBorder, "#000000") >= 3);
  });

  it("drops the input border below the supported minimum width", () => {
    const env = {};
    assert.equal(usesInputBorder(MIN_INPUT_BORDER_WIDTH, env), true);
    assert.equal(usesInputBorder(MIN_INPUT_BORDER_WIDTH - 1, env), false);
    assert.equal(usesInputBorder(80, { TUI_CLAUDE_STYLE_INPUT: "0" }), false);
  });

  it("normalizes carriage returns to newlines", () => {
    assert.equal(sanitizeInput("a\r\nb\rc"), "a\nb\nc");
  });

  it("replaces an @fragment without dropping the surrounding prompt", () => {
    const trigger = extractFileAcTrigger("see @src");
    assert.ok(trigger);
    assert.equal(trigger.fragment, "src");
    const replaced = trigger.replaceFn("src/App.tsx");
    assert.ok(replaced.startsWith("see "));
    assert.ok(replaced.endsWith("@src/App.tsx"));
  });

  it("recognizes Chinese and spaced file fragments", () => {
    const chinese = extractFileAcTrigger("@中文.md");
    assert.ok(chinese);
    assert.equal(chinese.fragment, "中文.md");

    const spaced = extractFileAcTrigger("@foo bar.ts");
    assert.ok(spaced);
    assert.equal(spaced.fragment, "foo bar.ts");
  });

  it("updates only the path after a slash command", () => {
    const trigger = extractFileAcTrigger("/read src");
    assert.ok(trigger);
    assert.equal(trigger.fragment, "src");
    assert.equal(trigger.replaceFn("src/App.tsx"), "/read src/App.tsx");
  });

  it("does not trigger file completion for a bare English word without path indicator", () => {
    const trigger = extractFileAcTrigger("app");
    assert.equal(trigger, null);
  });

  it("recognizes a bare fragment that contains a path indicator", () => {
    const trigger = extractFileAcTrigger("src/app");
    assert.ok(trigger);
    assert.equal(trigger.fragment, "src/app");
    assert.equal(trigger.replaceFn("src/tui/App.tsx"), "src/tui/App.tsx");
  });

  it("does not trigger file completion for version strings or filenames without path separators", () => {
    assert.equal(extractFileAcTrigger("v1.2.3"), null);
    assert.equal(extractFileAcTrigger("package.json"), null);
    assert.equal(extractFileAcTrigger("README.md"), null);
    assert.equal(extractFileAcTrigger("hello.world"), null);
  });

  it("triggers file completion for relative paths starting with ./ or ../", () => {
    const trigger1 = extractFileAcTrigger("./src/app");
    assert.ok(trigger1);
    assert.equal(trigger1.fragment, "./src/app");

    const trigger2 = extractFileAcTrigger("../lib/utils");
    assert.ok(trigger2);
    assert.equal(trigger2.fragment, "../lib/utils");
  });

  it("collects multiple @refs including Chinese and spaced names", () => {
    assert.deepEqual(
      parseAtRefs("see @中文.md and @foo bar.ts"),
      ["中文.md", "foo bar.ts"],
    );
  });

  it("extracts a single @ref from surrounding prose", () => {
    assert.deepEqual(parseAtRefs("read @src/tui/App.tsx please"), ["src/tui/App.tsx"]);
  });

  it("extracts multiple @refs in order", () => {
    assert.deepEqual(
      parseAtRefs("look at @foo/bar and @baz/qux"),
      ["foo/bar", "baz/qux"],
    );
  });

  it("returns nothing when the input has no @ref", () => {
    assert.deepEqual(parseAtRefs("no refs here"), []);
  });

  it("skips email-like tokens when collecting @refs", () => {
    assert.deepEqual(parseAtRefs("email me@host.com and @src/a.ts"), ["src/a.ts"]);
  });

  it("accepts Enter only for list-style autocomplete modes", () => {
    assert.equal(shouldAcceptAutocompleteOnEnter("command" as AcMode), true);
    assert.equal(shouldAcceptAutocompleteOnEnter("file" as AcMode), true);
    assert.equal(shouldAcceptAutocompleteOnEnter("model" as AcMode), true);
    assert.equal(shouldAcceptAutocompleteOnEnter("model-picker" as AcMode), true);
    assert.equal(shouldAcceptAutocompleteOnEnter("session-list" as AcMode), true);
    assert.equal(shouldAcceptAutocompleteOnEnter(null as unknown as AcMode), false);
    assert.equal(shouldAcceptAutocompleteOnEnter("model-setup" as AcMode), false);
    assert.equal(shouldAcceptAutocompleteOnEnter("custom-model-setup" as AcMode), false);
    assert.equal(shouldAcceptAutocompleteOnEnter("profile-list" as AcMode), false);
    assert.equal(shouldAcceptAutocompleteOnEnter("profile-name" as AcMode), false);
  });
});
