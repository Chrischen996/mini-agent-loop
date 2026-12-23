import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clipLogLine, createLogLineBuffer } from "../src/tui/log-line-buffer.ts";

describe("log line buffer", () => {
  it("splits chunks into complete lines", () => {
    const buffer = createLogLineBuffer(100);
    assert.deepEqual(buffer.push("one\ntwo\n"), ["one", "two"]);
    assert.deepEqual(buffer.push("three"), []);
    assert.deepEqual(buffer.push("!\n"), ["three!"]);
  });

  it("keeps a trailing partial line until flush", () => {
    const buffer = createLogLineBuffer(100);
    buffer.push("unterminated");
    assert.equal(buffer.flush(), "unterminated");
    assert.equal(buffer.flush(), undefined, "flush drains the buffer");
  });

  it("emits an over-budget pending chunk instead of buffering forever", () => {
    const buffer = createLogLineBuffer(5);
    const lines = buffer.push("x".repeat(21));
    assert.equal(lines.length, 1, "a newline-less writer is capped, not held");
    assert.equal(lines[0]!.length, 21, "the buffer splits; clipping is the capture's job");
  });

  it("clips lines with a marker that states how much was cut", () => {
    assert.equal(clipLogLine("abcdef", 3), "abc… (3 chars truncated)");
    assert.equal(clipLogLine("abc", 3), "abc");
  });
});
