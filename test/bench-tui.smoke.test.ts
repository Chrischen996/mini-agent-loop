import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  benchTarget,
  compareBaseline,
  formatJson,
  formatTable,
  targets,
  type BenchResult,
} from "../scripts/bench-tui.ts";
import {
  IncrementalTerminalRenderer,
} from "../src/tui/incremental-renderer.ts";
import { TurnEventBuffer } from "../src/tui/stream-buffer.ts";
import type { LoopEvent } from "../src/loop.ts";

/** Plain-object sink mirroring the bench script's `sizedSink` helper. */
function sizedSink(rows: number, columns: number) {
  const writes: string[] = [];
  const target = {
    rows,
    columns,
    write(value: string) {
      writes.push(value);
      return true;
    },
  };
  const writtenBytes = (): number =>
    writes.reduce((total, write) => total + write.length, 0);
  return { writes, target, writtenBytes };
}

function fabricatedResult(name: string, p95Ms: number): BenchResult {
  return {
    name,
    iterations: 1,
    warmup: 0,
    meanMs: p95Ms / 2,
    p50Ms: p95Ms / 2,
    p95Ms,
    maxMs: p95Ms,
    opsPerSec: p95Ms > 0 ? 1000 / p95Ms : Number.POSITIVE_INFINITY,
  };
}

describe("bench-tui smoke", () => {
  it("exposes a stable, uniquely-named target list", () => {
    assert.ok(targets.length >= 8, "expected at least 8 bench targets");
    const names = targets.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, "target names must be unique");
  });

  it("runs every target a handful of iterations without throwing", () => {
    for (const target of targets) {
      const result = benchTarget(target, { iterations: 3, warmup: 1 });
      assert.equal(result.name, target.name);
      assert.equal(result.iterations, 3);
      assert.ok(Number.isFinite(result.p50Ms), `${target.name}: p50 must be finite`);
      assert.ok(result.p50Ms >= 0, `${target.name}: p50 must be non-negative`);
      assert.ok(result.maxMs >= result.p95Ms, `${target.name}: max >= p95`);
    }
  });

  it("emits parseable JSON with one entry per target", () => {
    const results = targets.map((t) => benchTarget(t, { iterations: 2, warmup: 0 }));
    const json = JSON.parse(formatJson(results));
    assert.equal(json.length, targets.length);
    for (const entry of json) {
      assert.ok(typeof entry.name === "string" && entry.name.length > 0);
      assert.ok(Number.isFinite(entry.p95Ms), `${entry.name}: p95 must be finite in JSON`);
    }
    const table = formatTable(results);
    for (const target of targets) {
      assert.ok(table.includes(target.name), `table must list ${target.name}`);
    }
  });

  it("treats a missing baseline entry as new, not a regression", () => {
    const results = [fabricatedResult("x", 0.1)];
    const comparison = compareBaseline(results, []);
    assert.deepEqual(comparison.newTargets, ["x"]);
    assert.deepEqual(comparison.regressions, []);
    assert.equal(comparison.ok, true);
  });

  it("flags a >30% p95 regression and stays quiet under tolerance", () => {
    const results = [
      fabricatedResult("a", 20), // +100% over baseline 10
      fabricatedResult("b", 12), // +20% over baseline 10 (within 30% tolerance)
    ];
    const baseline = [
      { name: "a", p95Ms: 10, meanMs: 5 },
      { name: "b", p95Ms: 10, meanMs: 5 },
    ];
    const comparison = compareBaseline(results, baseline);
    assert.deepEqual(comparison.newTargets, []);
    assert.equal(comparison.regressions.length, 1);
    assert.match(comparison.regressions[0]!, /^a: p95 20\.000ms > baseline 10\.000ms \(\+100%\)$/);
    assert.equal(comparison.ok, false);
  });

  it("pins the unchanged-frame zero-byte invariant", () => {
    const sink = sizedSink(40, 120);
    const renderer = new IncrementalTerminalRenderer(sink.target as never, {
      mode: "document",
    });
    const frame = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    renderer.renderRows(frame);
    sink.writes.length = 0;
    renderer.renderRows(frame);
    assert.equal(sink.writtenBytes(), 0, "an identical frame must write zero bytes");
  });

  it("coalesces 50 same-kind deltas into a single emitted event", () => {
    const seen: LoopEvent[] = [];
    const buffer = new TurnEventBuffer((event) => seen.push(event), 80);
    const runId = buffer.start();
    for (let i = 0; i < 50; i += 1) {
      buffer.handle(runId, { type: "assistant_delta", text: "d", kind: "answer" });
    }
    buffer.handle(runId, {
      type: "context_compacted",
      beforeTokens: 0,
      afterTokens: 0,
      reason: "smoke",
    });
    // Consecutive same-kind deltas fold into one pending entry, so the flush
    // emits a single raw `assistant_delta` (the whole 50-char text) instead of
    // 50 separate events. That folding is the coalescing win.
    const answerDeltas = seen.filter((event) => event.type === "assistant_delta");
    assert.equal(answerDeltas.length, 1, "50 same-kind deltas must emit as one event");
    const merged = answerDeltas[0]!;
    if (merged.type === "assistant_delta") {
      assert.equal(merged.text.length, 50, "the folded delta carries all 50 chars");
    }
    assert.equal(seen.length, 2, "one folded delta + the triggering event");
    buffer.dispose();
  });

  it("emits an assistant_deltas event when reasoning and answer both stream", () => {
    const seen: LoopEvent[] = [];
    const buffer = new TurnEventBuffer((event) => seen.push(event), 80);
    const runId = buffer.start();
    buffer.handle(runId, { type: "assistant_delta", text: "r", kind: "reasoning" });
    buffer.handle(runId, { type: "assistant_delta", text: "a", kind: "answer" });
    buffer.handle(runId, {
      type: "context_compacted",
      beforeTokens: 0,
      afterTokens: 0,
      reason: "smoke",
    });
    const merged = seen.filter((event) => event.type === "assistant_deltas");
    assert.equal(merged.length, 1, "mixed reasoning+answer must coalesce into assistant_deltas");
    if (merged[0]!.type === "assistant_deltas") {
      assert.equal(merged[0]!.reasoning, "r");
      assert.equal(merged[0]!.answer, "a");
    }
    buffer.dispose();
  });
});
