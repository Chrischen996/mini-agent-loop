import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  ALTERNATE_SCREEN,
  MAIN_SCREEN,
  SHOW_CURSOR,
  enterAlternateScreen,
  handleFatalError,
  handleRestoreSignal,
  installTerminalRestoreGuards,
  resetTerminalRestoreForTests,
  restoreTerminal,
} from "../src/tui/terminal-restore.ts";
import { DISABLE_MOUSE_TRACKING, ENABLE_MOUSE_TRACKING } from "../src/tui/mouse-tracking.ts";

function sink(): { writes: string[]; target: { write(value: string): void } } {
  const writes: string[] = [];
  return { writes, target: { write: (value: string) => { writes.push(value); } } };
}

afterEach(() => {
  resetTerminalRestoreForTests();
});

describe("terminal restore", () => {
  it("enters the alternate screen with mouse tracking in one write", () => {
    const { writes, target } = sink();
    enterAlternateScreen(target);
    assert.deepEqual(writes, [`${ALTERNATE_SCREEN}${ENABLE_MOUSE_TRACKING}`]);
  });

  it("restores mouse tracking, cursor, and the main screen", () => {
    const { writes, target } = sink();
    restoreTerminal(target, { alternate: true });
    assert.deepEqual(writes, [`${DISABLE_MOUSE_TRACKING}${SHOW_CURSOR}${MAIN_SCREEN}`]);
  });

  it("is idempotent across repeated calls", () => {
    const { writes, target } = sink();
    restoreTerminal(target, { alternate: true });
    restoreTerminal(target, { alternate: true });
    assert.equal(writes.length, 1, "second restore must not write again");
  });

  it("writes nothing for the flow layouts", () => {
    const { writes, target } = sink();
    restoreTerminal(target, { alternate: false });
    assert.deepEqual(writes, []);
  });

  it("survives a throwing stdout", () => {
    const target = { write: () => { throw new Error("closed"); } };
    assert.doesNotThrow(() => restoreTerminal(target, { alternate: true }));
  });

  it("re-delivers the signal after restoring", () => {
    const { writes, target } = sink();
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    handleRestoreSignal("SIGTERM", {
      target,
      kill: (pid, signal) => { killed.push({ pid, signal }); },
      exit: () => { throw new Error("should not fall back to exit"); },
    });
    assert.equal(writes.length, 1);
    assert.deepEqual(killed, [{ pid: process.pid, signal: "SIGTERM" }]);
  });

  it("falls back to exit when the signal cannot be re-delivered", () => {
    const { target } = sink();
    const exits: number[] = [];
    handleRestoreSignal("SIGHUP", {
      target,
      kill: () => { throw new Error("unsupported"); },
      exit: (code) => { exits.push(code); },
    });
    assert.deepEqual(exits, [1]);
  });

  it("reports the fatal error and exits non-zero", () => {
    const { writes, target } = sink();
    const stderr = sink();
    const exits: number[] = [];
    handleFatalError(new Error("boom"), {
      target,
      stderr: stderr.target,
      exit: (code) => { exits.push(code); },
    });
    assert.equal(writes.length, 1);
    assert.match(stderr.writes.join(""), /boom/);
    assert.deepEqual(exits, [1]);
  });
});

describe("terminal restore guards", () => {
  const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

  it("installs and removes signal guards without changing listener counts", () => {
    const before = new Map(signals.map((signal) => [signal, process.listenerCount(signal)]));
    const { target } = sink();
    const dispose = installTerminalRestoreGuards(target, { alternate: true });
    for (const signal of signals) {
      assert.equal(process.listenerCount(signal), before.get(signal)! + 1, `${signal} guard installed`);
    }
    dispose();
    for (const signal of signals) {
      assert.equal(process.listenerCount(signal), before.get(signal)!, `${signal} guard removed`);
    }
  });

  it("installs nothing for the flow layouts", () => {
    const before = new Map(signals.map((signal) => [signal, process.listenerCount(signal)]));
    const { target } = sink();
    const dispose = installTerminalRestoreGuards(target, { alternate: false });
    for (const signal of signals) {
      assert.equal(process.listenerCount(signal), before.get(signal)!);
    }
    dispose();
  });

  it("is safe to dispose twice", () => {
    const { target } = sink();
    const dispose = installTerminalRestoreGuards(target, { alternate: true });
    dispose();
    assert.doesNotThrow(() => dispose());
  });
});
