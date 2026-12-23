// Process-level diagnostics must never paint over the session that owns the
// terminal. These tests pin the capture layer (line buffering, ANSI stripping,
// restore) and the root-container routing (active session only, held while the
// dashboard owns the screen).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createTuiLogCapture } from "../src/tui/log-capture.ts";
import { createAppendFileMirror, LOG_MIRROR_MAX_BYTES } from "../src/tui/log-mirror.ts";
import { stripAnsi } from "../src/tui/terminal-width.ts";

describe("tui log capture", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
  });

  it("strips styling so a notice row never prints escape bytes", () => {
    assert.equal(stripAnsi("\x1b[31m[llm] failed\x1b[0m"), "[llm] failed");
    assert.equal(stripAnsi("\x1b]0;title\x07plain"), "plain");
  });

  it("delivers complete lines and keeps a partial write buffered", () => {
    const capture = createTuiLogCapture();
    const lines: string[] = [];
    capture.subscribe((line) => lines.push(line));
    const restore = capture.installStderrCapture();
    restores.push(restore);

    process.stderr.write("first\nsecond");
    assert.deepEqual(lines, ["first"], "a partial line waits for its newline");

    process.stderr.write(" half\n");
    assert.deepEqual(lines, ["first", "second half"]);
  });

  it("restores stderr and flushes the trailing partial line", () => {
    const capture = createTuiLogCapture();
    const lines: string[] = [];
    capture.subscribe((line) => lines.push(line));
    const original = process.stderr.write;
    const restore = capture.installStderrCapture();

    process.stderr.write("tail without newline");
    assert.notEqual(process.stderr.write, original, "stderr is captured while installed");
    restore();

    assert.equal(process.stderr.write, original, "the original writer is restored");
    assert.deepEqual(lines, ["tail without newline"]);
  });

  it("does not recurse when a subscriber logs", () => {
    const capture = createTuiLogCapture();
    let calls = 0;
    capture.subscribe(() => {
      calls += 1;
      capture.emit("nested");
    });
    capture.emit("outer");
    assert.equal(calls, 1, "a re-entrant emit is dropped instead of recursing");
  });

  it("truncates oversized lines", () => {
    const capture = createTuiLogCapture({ maxLineLength: 10 });
    const lines: string[] = [];
    capture.subscribe((line) => lines.push(line));
    capture.emit("0123456789abcdef");
    assert.match(lines[0] ?? "", /^0123456789…/);
  });

  it("mirrors captured lines to disk so a swallowed crash stays debuggable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mini-agent-log-mirror-"));
    try {
      const file = path.join(dir, "nested", "diagnostics.log");
      const capture = createTuiLogCapture({ mirror: createAppendFileMirror(file) });
      capture.emit("first captured line");
      capture.emit("second captured line");
      assert.equal(
        readFileSync(file, "utf8"),
        "first captured line\nsecond captured line\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates the mirror once it reaches its size cap", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mini-agent-log-mirror-rotate-"));
    try {
      const file = path.join(dir, "diagnostics.log");
      const mirror = createAppendFileMirror(file);
      const chunk = "x".repeat(64 * 1024);
      for (let index = 0; index < Math.ceil(LOG_MIRROR_MAX_BYTES / chunk.length) + 2; index += 1) {
        mirror(chunk);
      }
      const current = readFileSync(file, "utf8").length;
      const rotated = readFileSync(`${file}.1`, "utf8").length;
      assert.ok(current <= LOG_MIRROR_MAX_BYTES, `current mirror grew past the cap: ${current}`);
      assert.ok(rotated > 0, "the previous file is kept for post-mortem context");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
