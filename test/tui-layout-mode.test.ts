import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_TUI_LAYOUT_MODE,
  NO_SCROLLBACK_TERMS,
  resolveTuiLayout,
  resolveTuiLayoutMode,
} from "../src/tui/layout-mode.ts";

describe("tui layout mode", () => {
  it("defaults to the alternate in-app scrolling layout without an env override", () => {
    assert.equal(resolveTuiLayoutMode({}), DEFAULT_TUI_LAYOUT_MODE);
    assert.equal(resolveTuiLayoutMode({}), "alternate");
  });

  it("selects the inline scrollback layout via MINI_AGENT_TUI_LAYOUT", () => {
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "inline" }), "inline");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "  INLINE " }), "inline");
  });

  it("keeps alternate selection explicit and falls back on garbage", () => {
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "alternate" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "alt" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "fullscreen" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: undefined }), "alternate");
  });
});

describe("automatic layout fallback", () => {
  it("leaves a normal terminal on the default alternate layout", () => {
    for (const term of ["xterm-256color", "screen-256color", "tmux-256color", "xterm-kitty", "wezterm"]) {
      const resolved = resolveTuiLayout({ TERM: term });
      assert.equal(resolved.mode, "alternate", `${term} keeps the alternate layout`);
      assert.equal(resolved.fallback, undefined, `${term} needs no explanation`);
    }
  });

  it("keeps terminals without usable scrollback on the alternate screen", () => {
    for (const term of NO_SCROLLBACK_TERMS) {
      const resolved = resolveTuiLayout({ TERM: term });
      assert.equal(resolved.mode, "alternate", `${term} must use the in-app scrolling layout`);
      assert.equal(resolved.fallback, undefined, `${term} is already using the safe default`);
    }
  });

  it("treats TERM case-insensitively and ignores surrounding space", () => {
    assert.equal(resolveTuiLayout({ TERM: "  DUMB " }).mode, "alternate");
    assert.equal(resolveTuiLayout({ TERM: "Linux" }).mode, "alternate");
  });

  it("keeps the default when TERM is unset or empty", () => {
    assert.equal(resolveTuiLayout({}).mode, "alternate");
    assert.equal(resolveTuiLayout({ TERM: "" }).mode, "alternate");
    assert.equal(resolveTuiLayout({ TERM: "   " }).mode, "alternate");
  });

  it("never second-guesses an explicit MINI_AGENT_TUI_LAYOUT", () => {
    // Explicit document on a scrollback-less terminal: honored, no fallback.
    const document = resolveTuiLayout({ TERM: "dumb", MINI_AGENT_TUI_LAYOUT: "document" });
    assert.equal(document.mode, "document");
    assert.equal(document.fallback, undefined);

    // Explicit inline likewise.
    const inline = resolveTuiLayout({ TERM: "dumb", MINI_AGENT_TUI_LAYOUT: "inline" });
    assert.equal(inline.mode, "inline");
    assert.equal(inline.fallback, undefined);

    // Every recognized spelling counts as explicit.
    for (const raw of ["document", "doc", "flow", "insert", "inline", "alternate", "alt"]) {
      const resolved = resolveTuiLayout({ TERM: "dumb", MINI_AGENT_TUI_LAYOUT: raw });
      assert.equal(resolved.fallback, undefined, `"${raw}" is an explicit choice`);
    }
  });

  it("uses the safe default for an unrecognized env value", () => {
    // Garbage is not an explicit choice; the default already supports in-app scrolling.
    const resolved = resolveTuiLayout({ TERM: "dumb", MINI_AGENT_TUI_LAYOUT: "fullscreen" });
    assert.equal(resolved.mode, "alternate");
    assert.equal(resolved.fallback, undefined);
  });

  it("does not fall back on multiplexers, which do keep scrollback", () => {
    for (const term of ["tmux", "tmux-256color", "screen", "screen.xterm-256color"]) {
      assert.equal(resolveTuiLayout({ TERM: term }).mode, "alternate", `${term} keeps the in-app scrolling layout`);
    }
  });
});
