import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ensureInspectorBound,
  openInspectorFromArgs,
  openInspectorForStartup,
  parseInspectArgs,
  stripInspectArgs,
} from "../src/tui/inspect.ts";
import { getStartupSessionRequest } from "../src/tui/session-serialization.ts";

describe("parseInspectArgs", () => {
  it("returns no inspector options when no inspect flag is present", () => {
    assert.equal(parseInspectArgs([]), null);
    assert.equal(parseInspectArgs(["--help", "value"]), null);
  });

  it("uses the default port for --inspect", () => {
    assert.deepEqual(parseInspectArgs(["--inspect"]), {
      enabled: true,
      breakOnStart: false,
      port: 9229,
    });
  });

  it("parses an explicit inspect port", () => {
    assert.deepEqual(parseInspectArgs(["--inspect=9010"]), {
      enabled: true,
      breakOnStart: false,
      port: 9010,
    });
  });

  it("marks --inspect-brk as break-on-start", () => {
    assert.deepEqual(parseInspectArgs(["--inspect-brk"]), {
      enabled: true,
      breakOnStart: true,
      port: 9229,
    });
    assert.deepEqual(parseInspectArgs(["--inspect-brk=9011"]), {
      enabled: true,
      breakOnStart: true,
      port: 9011,
    });
  });

  it("does not treat similarly named flags as inspect flags", () => {
    assert.equal(parseInspectArgs(["--inspection"]), null);
    assert.equal(parseInspectArgs(["--inspect-extra"]), null);
  });

  it("rejects malformed or out-of-range ports", () => {
    for (const value of ["", "abc", "1.5", "-1", "65536", "0"]) {
      assert.throws(() => parseInspectArgs([`--inspect=${value}`]), /Invalid inspector port/);
    }
  });
});

describe("stripInspectArgs", () => {
  it("removes every inspect spelling and keeps the rest in order", () => {
    assert.deepEqual(
      stripInspectArgs(["--inspect", "--resume", "abc", "--inspect-brk=9011", "--continue"]),
      ["--resume", "abc", "--continue"],
    );
    assert.deepEqual(stripInspectArgs(["--inspect=9229"]), []);
  });

  it("leaves similarly named flags alone", () => {
    assert.deepEqual(
      stripInspectArgs(["--inspection", "--inspect-extra", "--inspect-brk"]),
      ["--inspection", "--inspect-extra"],
    );
  });

  it("keeps the session parser from seeing a debugger flag", () => {
    const request = getStartupSessionRequest(stripInspectArgs(["--inspect=9229", "--resume", "s-1"]));
    assert.equal(request.resume, true);
    assert.equal(request.sessionId, "s-1");

    const withoutSession = getStartupSessionRequest(stripInspectArgs(["--inspect-brk=9229"]));
    assert.equal(withoutSession.resume, false);
    assert.equal(withoutSession.sessionId, undefined);
  });
});

describe("openInspectorFromArgs", () => {
  it("opens the inspector once with the parsed options", async () => {
    const calls: Array<{ port: number; host: string; breakOnStart: boolean }> = [];
    const options = await openInspectorFromArgs(["--inspect-brk=9011"], "127.0.0.1", (port, host, breakOnStart) => {
      calls.push({ port, host, breakOnStart });
    });
    assert.deepEqual(options, { enabled: true, breakOnStart: true, port: 9011 });
    assert.deepEqual(calls, [{ port: 9011, host: "127.0.0.1", breakOnStart: true }]);
  });

  it("does not open anything without an inspect flag", async () => {
    let opened = 0;
    const options = await openInspectorFromArgs(["--resume", "s-1"], "127.0.0.1", () => {
      opened += 1;
    });
    assert.equal(options, null);
    assert.equal(opened, 0);
  });
});

describe("openInspectorForStartup", () => {
  it("reports the endpoint once and keeps the inspector options", async () => {
    const lines: string[] = [];
    const calls: Array<{ port: number; host: string; breakOnStart: boolean }> = [];
    const options = await openInspectorForStartup(["--inspect=9012"], {
      stderr: { write: (line) => { lines.push(line); } },
      openImpl: (port, host, breakOnStart) => { calls.push({ port, host, breakOnStart }); },
    });
    assert.deepEqual(options, { enabled: true, breakOnStart: false, port: 9012 });
    assert.deepEqual(calls, [{ port: 9012, host: "127.0.0.1", breakOnStart: false }]);
    assert.deepEqual(lines, ["Inspector listening on 127.0.0.1:9012\n"]);
  });

  it("stays silent when no inspect flag is present", async () => {
    const lines: string[] = [];
    const options = await openInspectorForStartup(["--continue"], {
      stderr: { write: (line) => { lines.push(line); } },
      openImpl: () => { throw new Error("must not open"); },
    });
    assert.equal(options, null);
    assert.deepEqual(lines, []);
  });

  it("reports a failure without throwing so the TUI still starts", async () => {
    const lines: string[] = [];
    const options = await openInspectorForStartup(["--inspect=9013"], {
      stderr: { write: (line) => { lines.push(line); } },
      openImpl: () => { throw new Error("address already in use"); },
    });
    assert.equal(options, null);
    assert.deepEqual(lines, ["Failed to open inspector: address already in use\n"]);
  });

  it("reports a malformed port instead of rejecting startup", async () => {
    const lines: string[] = [];
    const options = await openInspectorForStartup(["--inspect=abc"], {
      stderr: { write: (line) => { lines.push(line); } },
    });
    assert.equal(options, null);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^Failed to open inspector: Invalid inspector port for --inspect: "abc"\n$/);
  });
});

describe("ensureInspectorBound", () => {
  it("accepts a bound inspector URL", () => {
    assert.doesNotThrow(() =>
      ensureInspectorBound("ws://127.0.0.1:9229/uuid", "127.0.0.1", 9229),
    );
  });

  it("turns node:inspector's silent bind failure into an error", () => {
    // node:inspector.open() does not throw when the port is taken; it only
    // leaves url() null. Without this check the startup banner lies.
    assert.throws(
      () => ensureInspectorBound(null, "127.0.0.1", 9229),
      /inspector did not bind to 127\.0\.0\.1:9229/,
    );
  });

  it("rejects an inspector already listening on a different port", () => {
    assert.throws(
      () => ensureInspectorBound("ws://127.0.0.1:8888/uuid", "127.0.0.1", 9229),
      /inspector did not bind to 127\.0\.0\.1:9229/,
    );
  });
});
