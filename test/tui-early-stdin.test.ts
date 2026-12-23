import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EarlyInputCapture } from "../src/tui/early-stdin.ts";
import type { ProbeStdin, ProbeStdout } from "../src/tui/cursor-probe.ts";

type Streams = {
  stdin: ProbeStdin;
  stdout: ProbeStdout;
  rawModes: boolean[];
  writes: string[];
  emit: (data: string) => void;
};

/** Build a raw-mode-capable fake stdin + stdout for the capture. */
function fakeStreams(): Streams {
  const rawModes: boolean[] = [];
  const writes: string[] = [];
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    isPaused: () => false,
    setRawMode: (mode: boolean) => {
      stdin.isRaw = mode;
      rawModes.push(mode);
      return stdin;
    },
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as ProbeStdin;
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    write: (data: string) => {
      writes.push(data);
      return true;
    },
  }) as unknown as ProbeStdout;
  const emit = (data: string) => stdin.emit("data", Buffer.from(data, "utf8"));
  return { stdin, stdout, rawModes, writes, emit };
}

describe("EarlyInputCapture (raw-grab + early buffering + DSR row)", () => {
  it("engages raw mode on construction and asks the terminal for the cursor row", () => {
    const { stdin, stdout, writes } = fakeStreams();
    new EarlyInputCapture(stdin, stdout, 300);
    assert.equal(stdin.isRaw, true, "raw mode engaged to suppress shell echo");
    assert.ok(writes.includes("\x1b[6n"), "DSR query written once at module-eval");
  });

  it("buffers early keystrokes and settles on the DSR row", async () => {
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 300);
    emit("he");
    // Simulate the terminal's DSR reply carrying a keystroke just before it.
    emit("llo\x1b[7;12R");
    const settled = await cap.settle();
    assert.equal(settled.row, 7, "cursor row captured for anchoring");
    assert.equal(settled.text, "hello", "early keystrokes buffered, DSR stripped");
  });

  it("settles immediately with the configured wait when the terminal never answers", async () => {
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 20);
    emit("abc");
    const started = Date.now();
    const settled = await cap.settle();
    assert.equal(settled.row, undefined, "no DSR reply -> bottom anchoring");
    assert.equal(settled.text, "abc");
    assert.ok(Date.now() - started <= 25, "bounded by the configured wait");
  });

  it("is immediate when the DSR wait is disabled (Apple_Terminal-style)", async () => {
    const { stdin, stdout, emit, writes } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 0);
    assert.ok(!writes.includes("\x1b[6n"), "no DSR query when the wait is disabled");
    emit("xyz");
    const started = Date.now();
    const settled = await cap.settle();
    assert.equal(settled.row, undefined);
    assert.equal(settled.text, "xyz");
    assert.ok(Date.now() - started < 20, "no wait when DSR disabled");
  });

  it("does not echo a DSR report into the buffered text", async () => {
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 300);
    // A lone DSR report with no surrounding keystrokes.
    emit("\x1b[3;5R");
    const settled = await cap.settle();
    assert.equal(settled.row, 3);
    assert.equal(settled.text, "", "the report itself is not typed text");
  });

  it("drops mouse reports so the wheel is not double-fired", async () => {
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 300);
    emit("a\x1b[<64;20;8Mb");
    const settled = await cap.settle();
    assert.equal(settled.text, "ab", "mouse report stripped, surrounding text kept");
  });

  it("restores the prior raw state on abort", async () => {
    const { stdin, stdout, emit, rawModes } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 300);
    emit("hi");
    cap.abort();
    assert.equal(stdin.isRaw, false, "raw mode restored to the prior (cooked) state");
    assert.deepEqual(rawModes, [true, false]);
  });

  it("handoff returns keys typed AFTER settle resolved (no swallow window)", async () => {
    // Regression: settle() memoizes a snapshot taken when the DSR reply
    // arrives, but the caller only reaches handoff() after the rest of
    // startup. Keys typed in that window flow into the buffer after the
    // snapshot, so handoff() must return a FRESH read, not the memoized one.
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 300);
    emit("pre");
    // The DSR reply settles the promise while startup continues.
    emit("\x1b[4;8R");
    const settled = await cap.settle();
    assert.equal(settled.text, "pre", "the settle snapshot holds pre-DSR keys");
    // Keys typed during the rest of startup, after settle() resolved.
    emit("late");
    const handedOff = cap.handoff();
    assert.equal(handedOff.row, 4, "the DSR row survives the handoff");
    assert.equal(handedOff.text, "prelate", "post-settle keys are included, none dropped");
    // After the handoff the caller owns the stream: further bytes are not
    // buffered by the (now detached) capture listeners.
    emit("x");
    assert.equal(cap.handoff().text, "prelate", "post-handoff input is left to Ink");
  });

  it("handoff returns the full buffer even when settle was immediate (DSR disabled)", async () => {
    const { stdin, stdout, emit } = fakeStreams();
    const cap = new EarlyInputCapture(stdin, stdout, 0);
    await cap.settle(); // immediate, empty at that point
    emit("typed-during-startup");
    const handedOff = cap.handoff();
    assert.equal(handedOff.row, undefined);
    assert.equal(handedOff.text, "typed-during-startup");
  });
});
