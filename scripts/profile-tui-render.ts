/**
 * Standalone TUI rendering CPU profile capture.
 *
 * Simulates a heavy streaming session: the incremental renderer painting
 * CJK-heavy frames (the benchmark's heaviest path), stream delta coalescing,
 * and the message-viewport row projection, interleaved like a live LLM stream.
 *
 * Outputs a .cpuprofile loadable in Chrome DevTools / speedscope, plus a
 * quick self-time summary on stdout.
 *
 * Usage: tsx scripts/profile-tui-render.ts [--seconds=10]
 */
import { Session } from "node:inspector";
import { writeFileSync } from "node:fs";

import { IncrementalTerminalRenderer } from "../src/tui/incremental-renderer.ts";
import { TurnEventBuffer } from "../src/tui/stream-buffer.ts";
import {
  MessageHeightCache,
  streamingAssistantRows,
} from "../src/tui/message-viewport.ts";

const seconds = (() => {
  const arg = process.argv.find((a) => a.startsWith("--seconds="));
  const value = arg ? Number(arg.split("=")[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : 10;
})();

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
  return { writes, target };
}

const CJK_SAMPLE = "汉字测试日本語中文한국어漢字テスト日本語中文한국어emoji👨‍👩‍👧‍👦🚀🌍";

function cjkFrame(index: number, lines: number): string[] {
  const row = `F${index} ${" ".repeat(4)}` + CJK_SAMPLE.repeat(6);
  const rows: string[] = new Array(lines);
  for (let i = 0; i < lines; i += 1) rows[i] = row;
  return rows;
}

/** Long streamed assistant content: mixed Chinese prose + code + lists. */
function streamedContent(index: number): string {
  return [
    `## 第 ${index} 段分析\n\n这是流式输出的第 ${index} 段内容，包含汉字、日本語、한국어以及 emoji 🚀🌍，用来测试宽度计算与换行投影是否在热路径上反复回退。`,
    "```ts\nexport function processRow(row: string): string {\n  const trimmed = row.trim();\n  return trimmed.length > 0 ? trimmed : '(空)';\n}\n```",
    `- 列表项 ${index}：渲染器必须保持行级 diff 的零字节不变帧\n- 列表项 ${index}.1：CJK 宽度缓存命中时近乎零开销\n\n\t缩进的代码块也常见于真实会话。`,
  ].join("\n\n");
}

function runWorkload(): void {
  const deadline = Date.now() + seconds * 1000;
  const { target } = sizedSink(40, 120);
  const renderer = new IncrementalTerminalRenderer(target as never, {
    mode: "document",
  });
  const seen: unknown[] = [];
  const buffer = new TurnEventBuffer((event) => seen.push(event), 80);
  const runId = buffer.start();
  const cache = new MessageHeightCache();
  const warmText = streamedContent(0);

  // Warm the viewport cache once, like a real session's first settled frame.
  streamingAssistantRows(warmText, { width: 120, thinkingMode: "hidden", cache });

  let frame = 0;
  while (Date.now() < deadline) {
    // 1. CJK-heavy streaming frame through the incremental renderer.
    renderer.renderRows(cjkFrame(frame % 9, 40));

    // 2. Streamed deltas coalesce through the turn event buffer.
    for (let i = 0; i < 50; i += 1) {
      buffer.handle(runId, { type: "assistant_delta", text: "d", kind: "answer" });
    }

    // 3. Viewport projection: settled prefix cached, growing tail re-projects.
    const content = `${warmText}\n第 ${frame} 行：流式尾部持续增长 🚀`;
    streamingAssistantRows(content, { width: 120, thinkingMode: "hidden", cache });

    frame += 1;
  }
}

// --- Profile capture ------------------------------------------------------

const session = new Session();
session.connect();
session.post("Profiler.enable", () => {
  session.post("Profiler.start");
  runWorkload();
  session.post("Profiler.stop", (err, { profile }: { profile: unknown }) => {
    if (err || !profile) {
      console.error("profile capture failed:", err);
      process.exit(1);
    }
    const out = "/tmp/tui-render.cpuprofile";
    writeFileSync(out, JSON.stringify(profile));

    const cpuProfile = profile as {
      nodes: { id: number; callFrame: { functionName: string; url: string }; hitCount: number }[];
      samples: number[];
    };
    const byFn = new Map<string, number>();
    let total = 0;
    for (const node of cpuProfile.nodes) {
      const fn = node.callFrame.functionName || "(anonymous)";
      byFn.set(fn, (byFn.get(fn) ?? 0) + node.hitCount);
      total += node.hitCount;
    }
    const top = [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log(`\nTotal samples: ${total} (~${(total / 1000).toFixed(1)}s on CPU)`);
    console.log("Top self-time functions:");
    for (const [fn, hits] of top) {
      const pct = total > 0 ? ((hits / total) * 100).toFixed(1) : "0.0";
      console.log(`  ${pct.padStart(5)}%  ${String(hits).padStart(6)}  ${fn}`);
    }
    console.log(`\nProfile written: ${out}`);
    session.disconnect();
    process.exit(0);
  });
});
