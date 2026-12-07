import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_TUI_LAYOUT_MODE,
  NO_SCROLLBACK_TERMS,
  resolveTuiLayout,
  resolveTuiLayoutMode,
} from "../src/tui/layout-mode.ts";

describe("tui layout mode", () => {
  it("defaults to the document full-flow layout without an env override", () => {
    assert.equal(resolveTuiLayoutMode({}), DEFAULT_TUI_LAYOUT_MODE);
    assert.equal(resolveTuiLayoutMode({}), "document");
  });

  it("selects the inline scrollback layout via MINI_AGENT_TUI_LAYOUT", () => {
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "inline" }), "inline");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "  INLINE " }), "inline");
  });

  it("keeps alternate selection explicit and falls back on garbage", () => {
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "alternate" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "alt" }), "alternate");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "fullscreen" }), "document");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: "" }), "document");
    assert.equal(resolveTuiLayoutMode({ MINI_AGENT_TUI_LAYOUT: undefined }), "document");
  });
});

describe("automatic layout fallback", () => {
  it("leaves a normal terminal on the default flow layout", () => {
    for (const term of ["xterm-256color", "screen-256color", "tmux-256color", "xterm-kitty", "wezterm"]) {
      const resolved = resolveTuiLayout({ TERM: term });
      assert.equal(resolved.mode, "document", `${term} keeps the document layout`);
      assert.equal(resolved.fallback, undefined, `${term} needs no explanation`);
    }
  });

  it("switches terminals without usable scrollback to the alternate screen", () => {
    for (const term of NO_SCROLLBACK_TERMS) {
      const resolved = resolveTuiLayout({ TERM: term });
      assert.equal(resolved.mode, "alternate", `${term} must not use the flow layout`);
      assert.ok(resolved.fallback, `${term} reports why it switched`);
      assert.equal(resolved.fallback?.requested, "document");
      assert.equal(resolved.fallback?.selected, "alternate");
      assert.match(resolved.fallback?.reason ?? "", /scrollback/);
      assert.match(resolved.fallback?.reason ?? "", /MINI_AGENT_TUI_LAYOUT=document/);
    }
  });

  it("treats TERM case-insensitively and ignores surrounding space", () => {
    assert.equal(resolveTuiLayout({ TERM: "  DUMB " }).mode, "alternate");
    assert.equal(resolveTuiLayout({ TERM: "Linux" }).mode, "alternate");
  });

  it("keeps the default when TERM is unset or empty", () => {
    assert.equal(resolveTuiLayout({}).mode, "document");
    assert.equal(resolveTuiLayout({ TERM: "" }).mode, "document");
    assert.equal(resolveTuiLayout({ TERM: "   " }).mode, "document");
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

  it("still applies the fallback for an unrecognized env value", () => {
    // Garbage is not an explicit choice, so the automatic guard still runs.
    const resolved = resolveTuiLayout({ TERM: "dumb", MINI_AGENT_TUI_LAYOUT: "fullscreen" });
    assert.equal(resolved.mode, "alternate");
    assert.equal(resolved.fallback?.requested, "document");
  });

  it("does not fall back on multiplexers, which do keep scrollback", () => {
    for (const term of ["tmux", "tmux-256color", "screen", "screen.xterm-256color"]) {
      assert.equal(resolveTuiLayout({ TERM: term }).mode, "document", `${term} keeps the flow layout`);
    }
  });
});
