import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanEarlySeed,
  consumeEarlyInput,
  stashEarlyInput,
} from "../src/tui/early-input.ts";

describe("cleanEarlySeed (seedable plain text only)", () => {
  it("returns empty for empty input", () => {
    assert.equal(cleanEarlySeed(""), "");
  });

  it("keeps plain typed text and strips control chars", () => {
    assert.equal(cleanEarlySeed("hello"), "hello");
    // \x1b is an ESC -> not seedable.
    assert.equal(cleanEarlySeed("\x1b[A"), "");
  });

  it("strips a trailing submit newline so it does not auto-send", () => {
    assert.equal(cleanEarlySeed("done\n"), "done");
    assert.equal(cleanEarlySeed("line1\nline2\n\n"), "line1\nline2");
  });

  it("keeps interior newlines and tabs (multiline prompt)", () => {
    assert.equal(cleanEarlySeed("a\nb\tc"), "a\nb\tc");
  });

  it("declines leftovers that carry ESC sequences (key chords / mouse)", () => {
    // Arrow keys, Ctrl chords, mouse reports all contain \x1b.
    assert.equal(cleanEarlySeed("\x1b[B"), "");
    assert.equal(cleanEarlySeed("\x1b[<64;20;8M"), "");
    assert.equal(cleanEarlySeed("hi\x1b[5;12R"), "");
  });

  it("declines empty-only control leftovers", () => {
    // Only control chars, no printable text.
    assert.equal(cleanEarlySeed("\x01\x02"), "");
  });
});

describe("stashEarlyInput / consumeEarlyInput (one-shot seed routing)", () => {
  it("stashes clean text and reports it as seedable", () => {
    assert.equal(stashEarlyInput("hello"), true, "clean text is stashed");
    assert.equal(consumeEarlyInput(), "hello");
  });

  it("does not stash ESC-carrying leftovers and reports non-seedable", () => {
    assert.equal(stashEarlyInput("\x1b[A"), false, "key sequences are not seeded");
  });

  it("is one-shot: second consume returns empty", () => {
    assert.equal(stashEarlyInput("hi"), true);
    assert.equal(consumeEarlyInput(), "hi");
    assert.equal(consumeEarlyInput(), "", "consumed exactly once");
  });

  it("returns empty when nothing was stashed", () => {
    assert.equal(stashEarlyInput(""), false);
    assert.equal(consumeEarlyInput(), "");
  });

  it("a later ESC leftover does not overwrite an earlier clean seed", () => {
    // Stash clean text first; an empty/ESC stash must not clobber it.
    assert.equal(stashEarlyInput("keep"), true);
    assert.equal(stashEarlyInput("\x1b[A"), false, "ESC leftover declines to seed");
    assert.equal(consumeEarlyInput(), "keep", "earlier clean text is preserved");
  });
});
