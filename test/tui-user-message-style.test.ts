// Theme-driven styling for user prompts in the transcript.
//
// The prompt block is the one transcript row that carries a background bar, so
// it exercises every layer of the render pipeline at once: the shared row
// projection (`messagePhysicalRows`), the Ink frame (`MessageFeed`), and the
// native-scrollback burst channel (`formatSealedRowsText`). These tests pin the
// invariants that make the three agree:
//
//   1. styling must not change row COUNTS (the viewport/height cache and the
//      stream-commit ledger both count rows);
//   2. the bar is padded in display cells, not code units, so CJK and emoji
//      prompts do not leave a ragged tinted edge;
//   3. the row stores a semantic SLOT, never a resolved hex value, so
//      `/theme` recolors already-projected rows without a rebuild.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ChatMessage } from "../src/tui/state.ts";
import { messagePhysicalRows, type PhysicalRow } from "../src/tui/message-rows.ts";
import { estimateMessageHeight } from "../src/tui/message-viewport.ts";
import { applyTheme, resetTheme, TUI_COLORS } from "../src/tui/theme.ts";
import { backgroundSlotColor, formatRenderLine } from "../src/tui/render-line-format.ts";
import { terminalStringWidth } from "../src/tui/terminal-width.ts";

afterEach(() => resetTheme());

const WIDTH = 40;

function userRows(text: string, width = WIDTH): PhysicalRow[] {
  const message: ChatMessage = { kind: "user", text };
  return messagePhysicalRows(message, 0, {
    width,
    thinkingMode: "summary",
    expanded: false,
    focused: false,
  });
}

/** Body rows only: the projection prepends a blank separator row. */
function promptRows(text: string, width = WIDTH): PhysicalRow[] {
  return userRows(text, width).filter((row) => row.style === "user");
}

describe("user prompt projection", () => {
  it("marks the first row and hangs the continuation rows", () => {
    const rows = promptRows("a".repeat(WIDTH * 3));
    assert.ok(rows.length > 1, "long prompt must wrap");
    assert.equal(rows[0]!.marker, "❯ ");
    for (const row of rows.slice(1)) {
      assert.equal(row.marker, "  ", "continuation rows align under the prompt body");
    }
  });

  it("keeps the marker out of `text` so stream-commit dedup and /search stay exact", () => {
    const rows = promptRows("hello");
    assert.equal(rows[0]!.text, "hello");
    assert.equal(rows[0]!.marker, "❯ ");
    assert.ok(!rows[0]!.text.includes("❯"));
  });

  it("carries the semantic background slot, not a resolved color", () => {
    const row = promptRows("hello")[0]!;
    assert.equal(row.background, "user");
    // A hex value here would freeze the color at projection time and `/theme`
    // could not recolor the row without invalidating the height cache.
    assert.ok(!/^#/.test(String(row.background)));
  });

  it("never lets a styled row exceed the feed content width", () => {
    // CJK: two display cells per character, one code point each.
    for (const text of ["hello", "汉".repeat(60), "😀".repeat(30), "a 汉 😀 mixed 文本"]) {
      for (const row of promptRows(text)) {
        const painted = terminalStringWidth(`${row.marker ?? ""}${row.text}`);
        assert.ok(painted <= WIDTH - 2, `row too wide (${painted}): ${JSON.stringify(row.text)}`);
      }
    }
  });

  it("does not change the row count the viewport and height cache count", () => {
    for (const text of ["short", "汉".repeat(60), "a\nb\nc", "x".repeat(WIDTH * 2)]) {
      const message: ChatMessage = { kind: "user", text };
      assert.equal(
        userRows(text).length,
        estimateMessageHeight(message, {
          width: WIDTH,
          thinkingMode: "summary",
          expandedThinking: new Set(),
          index: 0,
        }),
        `projection and estimate disagree for ${JSON.stringify(text.slice(0, 12))}`,
      );
    }
  });

  it("pads the background bar to the content width in display cells", () => {
    for (const text of ["hello", "汉".repeat(5), "😀"]) {
      const row = promptRows(text)[0]!;
      const barWidth = row.fillWidth!;
      const painted = terminalStringWidth(`${row.marker ?? ""}${row.text}`);
      assert.ok(barWidth >= painted, "the bar must cover the painted text");
      // The padding the renderers append is what closes the gap; it must be a
      // non-negative count derived from display width.
      assert.ok(Number.isInteger(barWidth - painted));
      assert.ok(barWidth - painted >= 0);
    }
  });

  it("keeps attachment rows in the prompt's hanging-indent column", () => {
    const message: ChatMessage = {
      kind: "user",
      text: "look",
      images: [{ path: "/tmp/shot.png", mediaType: "image/png" }] as never,
    };
    const rows = messagePhysicalRows(message, 0, {
      width: WIDTH,
      thinkingMode: "summary",
      expanded: false,
      focused: false,
    });
    const image = rows.find((row) => row.key.includes("-image-"));
    assert.ok(image, "attachment row missing");
    assert.equal(image.marker, "  ");
    assert.equal(image.background, undefined, "attachments stay outside the tinted bar");
  });
});

describe("user prompt follows the live theme", () => {
  it("resolves the background slot at paint time", () => {
    resetTheme();
    const claudeBg = backgroundSlotColor("user");
    assert.equal(claudeBg, TUI_COLORS.userBg);

    applyTheme("solarized-dark");
    const solarizedBg = backgroundSlotColor("user");
    assert.equal(solarizedBg, TUI_COLORS.userBg);
    assert.notEqual(solarizedBg, claudeBg, "switching themes must change the bar color");

    resetTheme();
    assert.equal(backgroundSlotColor("user"), claudeBg);
  });

  it("leaves the row projection identical across theme switches", () => {
    const before = promptRows("same prompt").map((row) => ({ ...row }));
    applyTheme("dracula-dark");
    const after = promptRows("same prompt").map((row) => ({ ...row }));
    assert.deepEqual(after, before, "rows carry slots only, so the projection is theme-independent");
  });

  it("emits the themed truecolor background for the headless prompt row", () => {
    applyTheme("solarized-dark");
    const out = formatRenderLine({ key: "k", text: "hi", prefix: "❯ ", style: "user", background: "user", fillWidth: 12 });
    // solarized-dark resolves userBg through DarkGray #073642.
    assert.match(out, /48;2;7;54;66/);
    resetTheme();
    assert.match(
      formatRenderLine({ key: "k", text: "hi", prefix: "❯ ", style: "user", background: "user", fillWidth: 12 }),
      /48;5;236/,
      "the default theme keeps its legacy 256-color bar",
    );
  });

  it("gives the prompt marker its own accent run instead of the muted gutter", () => {
    resetTheme();
    const out = formatRenderLine({ key: "k", text: "hi", prefix: "❯ ", style: "user" });
    // The marker opens its own SGR sequence so it can differ from the body.
    assert.match(out, /\x1b\[38;2;\d+;\d+;\d+m❯ /, "marker is not its own color run");
  });
});

describe("scrollback burst channel paints the same bar", () => {
  it("emits the accent marker, the body and a padded background bar", async () => {
    const { formatSealedRowsText } = await import("../src/tui/components/MessageFeed.tsx");
    resetTheme();
    const rows = promptRows("hello");
    const out = formatSealedRowsText(rows);

    // One physical line per row, each self-contained (leading reset + trailing
    // hard reset) so styling can never bleed into neighbouring scrollback.
    const lines = out.trimEnd().split("\n");
    assert.equal(lines.length, rows.length);
    for (const line of lines) {
      assert.match(line, /^\x1b\[0m /, "row does not open with a reset + feed padding");
      assert.match(line, /\x1b\[0m$/, "row does not end with a hard reset");
    }

    const first = lines[0]!;
    // The marker gets its own accent run (C.user) instead of the body color.
    assert.match(first, /\x1b\[[0-9;]*38;2;122;180;232[0-9;]*m❯ /, "marker is not the user accent");
    // The default theme keeps its legacy 256-color bar, and the pad sits
    // INSIDE the open SGR run so the tint reaches the content edge.
    assert.match(first, /48;5;236/);
    const plain = first.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(
      terminalStringWidth(plain),
      rows[0]!.fillWidth!,
      "the painted row does not fill the background bar width",
    );
  });

  it("follows a theme switch without reprojecting the rows", async () => {
    const { formatSealedRowsText } = await import("../src/tui/components/MessageFeed.tsx");
    const rows = promptRows("hello");
    resetTheme();
    assert.match(formatSealedRowsText(rows), /48;5;236/);
    applyTheme("solarized-dark");
    assert.match(
      formatSealedRowsText(rows),
      /48;2;7;54;66/,
      "the same row array must repaint in the new palette",
    );
    resetTheme();
  });

  it("pads wide glyphs by display width, not code units", async () => {
    const { formatSealedRowsText } = await import("../src/tui/components/MessageFeed.tsx");
    resetTheme();
    const rows = promptRows("汉汉汉");
    // Strip SGR but keep the trailing pad: the pad IS what closes the bar.
    const plain = formatSealedRowsText(rows)
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split("\n")[0]!;
    assert.equal(terminalStringWidth(plain), rows[0]!.fillWidth!, "CJK prompt left a ragged bar");
  });
});
