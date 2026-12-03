/**
 * TUI performance micro-benchmarks (zero third-party dependencies).
 *
 * Measures the hot paths that keep the terminal UI smooth while the LLM
 * streams: the row-level diff renderer (zero-byte unchanged frames, full
 * repaints, CJK/emoji-dense frames, static bursts), the streamed-delta
 * coalescing buffer, the memoized string-width caches, the streaming
 * physical-row projection, and the perf-monitor bookkeeping overhead.
 *
 * Everything runs against an in-memory fake WriteStream sink (the same
 * pattern the unit tests use), so no real TTY, terminal, or API key is
 * required and results are deterministic enough to diff against a baseline.
 *
 * Usage:
 *   npm run bench                       # human table (single run, fast)
 *   npm run bench:json                  # machine-readable JSON on stdout
 *   npm run bench:baseline              # best-of-3 denoised run compared
 *                                        # to the checked-in baseline; exit 1
 *                                        # when any target's p95 is >50% above
 *   npm run bench:update                # best-of-3 denoised run written to
 *                                        # scripts/bench-tui.baseline.json
 *   tsx scripts/bench-tui.ts --iterations=500 --target=renderer:redraw-120x40
 *   tsx scripts/bench-tui.ts --json --stable   # explicit best-of-3 min p95
 *
 * Gate/capture paths use "best-of-N min" denoising (the minimum p95 across
 * 3 runs): p95 is already a stable order statistic, and taking the minimum
 * across independent runs makes the number robust against GC spikes and
 * machine load, which is what made a raw p95-vs-baseline gate flaky.
 *
 * The file exports its targets so the smoke test can import and exercise
 * them without triggering the CLI (auto-run is gated on argv[1]).
 */

import process from "node:process";

import {
  IncrementalTerminalRenderer,
} from "../src/tui/incremental-renderer.ts";
import {
  getRenderStats,
  recordFramePaint,
  resetRenderStats,
} from "../src/tui/perf-monitor.ts";
import {
  TurnEventBuffer,
} from "../src/tui/stream-buffer.ts";
import {
  clearTerminalWidthCaches,
  terminalStringWidth,
} from "../src/tui/terminal-width.ts";
import {
  MessageHeightCache,
  streamingAssistantRows,
} from "../src/tui/message-viewport.ts";
import type { LoopEvent } from "../src/loop.ts";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export type BenchResult = {
  name: string;
  /** Measured (non-warmup) iterations. */
  iterations: number;
  /** Warmup iterations excluded from the samples. */
  warmup: number;
  /** Mean per-iteration cost in ms. */
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** Throughput for the per-iteration workload (1000 / meanMs). */
  opsPerSec: number;
};

export type BenchTarget = {
  name: string;
  /** What the target measures, in one line. */
  description: string;
  /** Build a fixture; called once before warmup and again before measurement. */
  prepare?: () => unknown;
  /** One measured iteration. `index` is the 0-based iteration number. */
  run: (index: number, fixture: unknown) => void;
};

/**
 * Time `target` over `iterations` measured iterations after `warmup`.
 * Returns a BenchResult; does not throw on a fast target (meanMs can be 0).
 */
export function benchTarget(
  target: BenchTarget,
  options: { iterations?: number; warmup?: number } = {},
): BenchResult {
  const iterations = Math.max(1, options.iterations ?? DEFAULT_ITERATIONS);
  const warmup = Math.max(0, options.warmup ?? DEFAULT_WARMUP);

  const fixture = target.prepare?.() ?? null;
  for (let i = 0; i < warmup; i += 1) target.run(i, fixture);

  const samples: number[] = new Array(iterations);
  for (let i = 0; i < iterations; i += 1) {
    const startedAt = performance.now();
    target.run(i, fixture);
    samples[i] = performance.now() - startedAt;
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const meanMs = samples.reduce((total, value) => total + value, 0) / samples.length;
  const pick = (quantile: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))] ?? 0;
  return {
    name: target.name,
    iterations,
    warmup,
    meanMs,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted[sorted.length - 1] ?? 0,
    opsPerSec: meanMs > 0 ? 1000 / meanMs : Number.POSITIVE_INFINITY,
  };
}

const DEFAULT_ITERATIONS = 800;
const DEFAULT_WARMUP = 50;
/** Independent runs taken for gate/capture denoising (min p95 wins). */
const DEFAULT_STABLE_RUNS = 3;

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

/**
 * Plain-object sink sized like the docs' 40x120 measurement condition. Mirrors
 * the `sizedSink` helper in test/tui-incremental-renderer.test.ts: the renderer
 * only reads `rows`/`columns` and calls `write(string)`, and callers pass the
 * sink through as `never` to satisfy the `WriteStream` constructor type.
 */
function sizedSink(rows: number, columns: number): {
  writes: string[];
  target: { rows: number; columns: number; write(value: string): boolean };
  writtenBytes(): number;
} {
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

function asciiFrame(index: number, lines: number): string[] {
  const rows: string[] = new Array(lines);
  for (let i = 0; i < lines; i += 1) {
    rows[i] = `F${index} L${String(i).padStart(2, "0")} ${"a".repeat(48)}`;
  }
  return rows;
}

const CJK_SAMPLE =
  "汉字测试日本語中文한국어漢字テスト日本語中文한국어emoji👨‍👩‍👧‍👦🚀🌍";

function cjkFrame(index: number, lines: number): string[] {
  // Repeat the sample so each row clearly exceeds the column budget: the
  // repaint must run safeRowText/truncateTerminalText over wide grapheme
  // runs, which is the hot path that keeps CJK streaming from mis-wrapping.
  const row = `F${index} ${" ".repeat(4)}` + CJK_SAMPLE.repeat(6);
  const rows: string[] = new Array(lines);
  for (let i = 0; i < lines; i += 1) {
    rows[i] = row;
  }
  return rows;
}

const TERMINAL_ROWS = 40;
const TERMINAL_COLUMNS = 120;

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

export const targets: BenchTarget[] = [
  {
    name: "renderer:unchanged-frame",
    description:
      "renderRows of an identical 40-line frame; expects zero bytes written",
    prepare() {
      const sink = sizedSink(TERMINAL_ROWS, TERMINAL_COLUMNS);
      const renderer = new IncrementalTerminalRenderer(sink.target as never, {
        mode: "document",
      });
      const frame = asciiFrame(0, TERMINAL_ROWS);
      renderer.renderRows(frame); // establish the diff baseline
      return { sink, renderer, frame };
    },
    run(_index, fixture) {
      const { sink, renderer, frame } = fixture as {
        sink: ReturnType<typeof sizedSink>;
        renderer: IncrementalTerminalRenderer;
        frame: string[];
      };
      sink.writes.length = 0;
      renderer.renderRows(frame);
      // Guard: an identical frame must stay byte-for-byte silent. Failing
      // loudly here (instead of inflating the metric) keeps the regression
      // visible the moment the diff baseline logic breaks.
      const bytes = sink.writtenBytes();
      if (bytes > 0) {
        throw new Error(
          `renderer:unchanged-frame invariant violated — no-change frame wrote ${bytes} bytes`,
        );
      }
    },
  },
  {
    name: "renderer:redraw-120x40",
    description: "full 40-line ASCII repaint, every row changes per frame",
    prepare() {
      resetRenderStats();
      const sink = sizedSink(TERMINAL_ROWS, TERMINAL_COLUMNS);
      const renderer = new IncrementalTerminalRenderer(sink.target as never, {
        mode: "document",
      });
      renderer.renderRows(asciiFrame(0, TERMINAL_ROWS));
      return { sink, renderer };
    },
    run(index, fixture) {
      const { renderer } = fixture as {
        renderer: IncrementalTerminalRenderer;
      };
      renderer.renderRows(asciiFrame(index, TERMINAL_ROWS));
    },
  },
  {
    name: "renderer:cjk-heavy",
    description: "40-line CJK/emoji-dense repaint (width-cache hot path)",
    prepare() {
      resetRenderStats();
      const sink = sizedSink(TERMINAL_ROWS, TERMINAL_COLUMNS);
      const renderer = new IncrementalTerminalRenderer(sink.target as never, {
        mode: "document",
      });
      renderer.renderRows(cjkFrame(0, TERMINAL_ROWS));
      return { renderer };
    },
    run(index, fixture) {
      const { renderer } = fixture as { renderer: IncrementalTerminalRenderer };
      renderer.renderRows(cjkFrame(index, TERMINAL_ROWS));
    },
  },
  {
    name: "renderer:static-burst",
    description:
      "emitStaticBurst safe path with 3 pinned chrome rows (no-erase)",
    prepare() {
      resetRenderStats();
      const sink = sizedSink(TERMINAL_ROWS, TERMINAL_COLUMNS);
      const renderer = new IncrementalTerminalRenderer(sink.target as never, {
        mode: "document",
      });
      renderer.setPinnedRows(3);
      renderer.renderRows(asciiFrame(0, TERMINAL_ROWS));
      return { renderer };
    },
    run(index, fixture) {
      const { renderer } = fixture as { renderer: IncrementalTerminalRenderer };
      renderer.emitStaticBurst(`sealed line ${index % 7}\nsecond sealed line\n`);
      // Keep a live frame below the burst so the safe path stays hot.
      renderer.renderRows(asciiFrame(index, TERMINAL_ROWS));
    },
  },
  {
    name: "stream-buffer:merge-50deltas",
    description:
      "feed 50 streamed same-kind deltas; coalesced into ONE emitted event instead of 50",
    prepare() {
      const seen: LoopEvent[] = [];
      const buffer = new TurnEventBuffer((event) => seen.push(event), 80);
      const runId = buffer.start();
      return { seen, buffer, runId };
    },
    run(_index, fixture) {
      const { seen, buffer, runId } = fixture as {
        seen: LoopEvent[];
        buffer: TurnEventBuffer;
        runId: number;
      };
      seen.length = 0;
      for (let i = 0; i < 50; i += 1) {
        buffer.handle(runId, { type: "assistant_delta", text: "d", kind: "answer" });
      }
      // A non-delta event forces the pending coalesced flush to emit.
      buffer.handle(runId, {
        type: "context_compacted",
        beforeTokens: 0,
        afterTokens: 0,
        reason: "bench",
      });
    },
  },
  {
    name: "terminal-width:cold",
    description:
      "terminalStringWidth over 200 distinct lines with both width caches cleared",
    prepare() {
      clearTerminalWidthCaches();
      return linesOfDistinctTexts(200);
    },
    run(index, fixture) {
      const lines = fixture as string[];
      // Re-measure the same line each iteration; the cold cache recomputes
      // the ANSI strip + grapheme scan on every distinct string.
      clearTerminalWidthCaches();
      for (const line of lines) terminalStringWidth(line);
      void index;
    },
  },
  {
    name: "terminal-width:hot",
    description:
      "terminalStringWidth over the same 200 lines with warm caches",
    prepare() {
      const lines = linesOfDistinctTexts(200);
      clearTerminalWidthCaches();
      for (const line of lines) terminalStringWidth(line); // warm both caches
      return lines;
    },
    run(_index, fixture) {
      const lines = fixture as string[];
      for (const line of lines) terminalStringWidth(line);
    },
  },
  {
    name: "viewport:streaming-cold",
    description:
      "streamingAssistantRows without a cache (full re-projection each call)",
    prepare() {
      return { cache: undefined, text: streamingSampleText(2000) };
    },
    run(index, fixture) {
      const { text } = fixture as { text: string };
      streamingAssistantRows(`${text}\n${index}`, { width: TERMINAL_COLUMNS, thinkingMode: "hidden" });
    },
  },
  {
    name: "viewport:streaming-hot",
    description:
      "streamingAssistantRows with a MessageHeightCache (settled-prefix O(1))",
    prepare() {
      const cache = new MessageHeightCache();
      streamingAssistantRows(streamingSampleText(2000), {
        width: TERMINAL_COLUMNS,
        thinkingMode: "hidden",
        cache,
      });
      return { cache };
    },
    run(index, fixture) {
      const { cache } = fixture as { cache: MessageHeightCache };
      streamingAssistantRows(`${streamingSampleText(2000)}\n${index}`, {
        width: TERMINAL_COLUMNS,
        thinkingMode: "hidden",
        cache,
      });
    },
  },
  {
    name: "perf-monitor:recordFramePaint",
    description: "recordFramePaint bookkeeping cost (should be negligible)",
    prepare() {
      resetRenderStats();
      return 0;
    },
    run(index, _fixture) {
      recordFramePaint(0.4, 40, 1_000 + index);
      void getRenderStats();
    },
  },
];

function linesOfDistinctTexts(count: number): string[] {
  const lines: string[] = new Array(count);
  const sample = "a1b2c3漢字テスト日本語中文한국어🚀";
  for (let i = 0; i < count; i += 1) {
    lines[i] = `line ${i} ${sample.slice(0, 40 + (i % 50))}`;
  }
  return lines;
}

function streamingSampleText(length: number): string {
  const base = "streaming assistant text line for benchmarking the viewport\n";
  let text = "";
  while (text.length < length) text += base;
  return text.slice(0, length);
}

// ---------------------------------------------------------------------------
// Reporting + baseline
// ---------------------------------------------------------------------------

export function runAll(
  options: { iterations?: number; warmup?: number; only?: string } = {},
): BenchResult[] {
  const selected = options.only
    ? targets.filter((t) => t.name === options.only)
    : targets;
  const list = selected.length > 0 ? selected : targets;
  return list.map((target) => benchTarget(target, options));
}

/**
 * Denoised results: run every target `times` times and keep the MIN p95/p50/
 * mean per target. Used by the baseline gate and `bench:update` so a GC
 * spike or a loaded machine does not produce a false regression.
 */
export function stableRunAll(
  options: { iterations?: number; warmup?: number; only?: string } = {},
  times = DEFAULT_STABLE_RUNS,
): BenchResult[] {
  const runs: BenchResult[][] = Array.from({ length: Math.max(1, times) }, () =>
    runAll(options),
  );
  const first = runs[0]!;
  return first.map((result, index) => {
    const siblings = runs.map((run) => run[index]!);
    const min = (pick: (r: BenchResult) => number): number =>
      Math.min(...siblings.map(pick));
    const meanMs = min((r) => r.meanMs);
    return {
      ...result,
      meanMs,
      p50Ms: min((r) => r.p50Ms),
      p95Ms: min((r) => r.p95Ms),
      maxMs: min((r) => r.maxMs),
      opsPerSec: meanMs > 0 ? 1000 / meanMs : Number.POSITIVE_INFINITY,
    };
  });
}

export function formatTable(results: BenchResult[]): string {
  const rows: Array<Record<string, string>> = results.map((r) => ({
    name: r.name,
    mean: `${r.meanMs.toFixed(4)}ms`,
    p50: `${r.p50Ms.toFixed(4)}ms`,
    p95: `${r.p95Ms.toFixed(4)}ms`,
    max: `${r.maxMs.toFixed(4)}ms`,
    ops: Number.isFinite(r.opsPerSec) ? `${Math.round(r.opsPerSec)}/s` : "∞",
    iter: String(r.iterations),
  }));
  const header: Record<string, string> = { name: "target", mean: "mean", p50: "p50", p95: "p95", max: "max", ops: "throughput", iter: "iters" };
  const widths: Record<string, number> = {};
  for (const key of Object.keys(header)) {
    widths[key] = Math.max(header[key]!.length, ...rows.map((row) => row[key]!.length));
  }
  const line = (cells: Record<string, string>) =>
    ` ${Object.keys(header)
      .map((key) => cells[key]!.padEnd(widths[key]!))
      .join(" | ")}`;
  const sep = Object.keys(header).map((key) => "-".repeat(widths[key]!)).join("-+-");
  return [
    "TUI micro-benchmark (40x120 sink, fake WriteStream, no TTY required)",
    line(header),
    sep,
    ...rows.map(line),
  ].join("\n");
}

export function formatJson(results: BenchResult[]): string {
  const out = results.map((r) => ({
    name: r.name,
    meanMs: round3(r.meanMs),
    p50Ms: round3(r.p50Ms),
    p95Ms: round3(r.p95Ms),
    maxMs: round3(r.maxMs),
    opsPerSec: Number.isFinite(r.opsPerSec) ? Math.round(r.opsPerSec) : null,
    iterations: r.iterations,
  }));
  return `${JSON.stringify(out, null, 2)}\n`;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export type BaselineEntry = { name: string; p95Ms: number; meanMs: number };

/**
 * Compare measured results against a baseline. A target is a regression when
 * its p95 is more than `tolerance` (default 50%) above the baseline p95.
 * Both sides should be denoised (stableRunAll) numbers; a raw single-run
 * p95 against a checked-in baseline is too noisy on dev machines.
 * Missing baseline entries are treated as "new", not regressions.
 */
export function compareBaseline(
  results: BenchResult[],
  baseline: BaselineEntry[],
  tolerance = 0.5,
): { regressions: string[]; newTargets: string[]; ok: boolean } {
  const byName = new Map(baseline.map((b) => [b.name, b]));
  const regressions: string[] = [];
  const newTargets: string[] = [];
  for (const result of results) {
    const base = byName.get(result.name);
    if (!base) {
      newTargets.push(result.name);
      continue;
    }
    if (base.p95Ms <= 0) continue;
    if (result.p95Ms > base.p95Ms * (1 + tolerance)) {
      regressions.push(
        `${result.name}: p95 ${result.p95Ms.toFixed(3)}ms > baseline ${base.p95Ms.toFixed(3)}ms (+${Math.round(((result.p95Ms / base.p95Ms - 1) * 100))}%)`,
      );
    }
  }
  return { regressions, newTargets, ok: regressions.length === 0 };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  iterations?: number;
  warmup?: number;
  json: boolean;
  stable: boolean;
  target?: string;
  baselineFile?: string;
} {
  const parsed: {
    iterations?: number;
    warmup?: number;
    json: boolean;
    stable: boolean;
    target?: string;
    baselineFile?: string;
  } = { json: false, stable: false };
  for (const arg of argv) {
    if (arg.startsWith("--iterations=")) parsed.iterations = Number.parseInt(arg.slice(13), 10);
    else if (arg.startsWith("--warmup=")) parsed.warmup = Number.parseInt(arg.slice(9), 10);
    else if (arg.startsWith("--target=")) parsed.target = arg.slice(9);
    else if (arg.startsWith("--baseline=")) parsed.baselineFile = arg.slice(11);
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--stable") parsed.stable = true;
  }
  return parsed;
}

function isDirectRun(): boolean {
  const arg1 = process.argv[1] ?? "";
  return arg1.length > 0 && arg1.endsWith("bench-tui.ts");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const baselineFile = args.baselineFile;
  // Gate and capture paths are denoised; plain `bench` stays a fast single run.
  const useStable = args.stable || baselineFile !== undefined;
  const results = useStable
    ? stableRunAll({
        iterations: Number.isFinite(args.iterations) ? args.iterations : undefined,
        warmup: Number.isFinite(args.warmup) ? args.warmup : undefined,
        only: args.target,
      })
    : runAll({
        iterations: Number.isFinite(args.iterations) ? args.iterations : undefined,
        warmup: Number.isFinite(args.warmup) ? args.warmup : undefined,
        only: args.target,
      });

  if (args.json) {
    process.stdout.write(formatJson(results));
  } else {
    process.stdout.write(`${formatTable(results)}\n`);
  }

  if (baselineFile) {
    import("node:fs")
      .then(({ readFileSync }) => {
        const baseline = JSON.parse(
          readFileSync(baselineFile, "utf8"),
        ) as BaselineEntry[];
        const comparison = compareBaseline(results, baseline);
        for (const regression of comparison.regressions) {
          process.stderr.write(`[bench:baseline] regression ${regression}\n`);
        }
        for (const name of comparison.newTargets) {
          process.stderr.write(`[bench:baseline] new target not in baseline: ${name}\n`);
        }
        if (!comparison.ok) process.exitCode = 1;
      })
      .catch((error) => {
        process.stderr.write(`[bench:baseline] failed to load ${baselineFile}: ${String(error)}\n`);
        process.exitCode = 2;
      });
  }
}

if (isDirectRun()) main();
