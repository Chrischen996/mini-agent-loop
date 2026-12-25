import { open, stat } from "node:fs/promises";
import type { LogChunk, LogSearchOptions, LogSearchResult } from "./types.js";

const MAX_SEARCH_MATCHES = 200;

function completeUtf8PrefixLength(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  let lead = buffer.length - 1;
  while (lead >= 0 && (buffer[lead]! & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return 0;
  const byte = buffer[lead]!;
  const expected = byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return buffer.length - lead < expected ? lead : buffer.length;
}

export async function readLogChunk(
  taskId: string,
  logPath: string,
  offset = 0,
  limitBytes = 16 * 1024,
): Promise<LogChunk> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 4 || limitBytes > 65536) {
    throw new Error("limitBytes must be between 4 and 65536");
  }
  const size = (await stat(logPath)).size;
  const start = Math.min(offset, size);
  const bytesToRead = Math.min(limitBytes, size - start);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await open(logPath, "r");
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(buffer, 0, bytesToRead, start));
  } finally {
    await handle.close();
  }
  const safeLength = completeUtf8PrefixLength(buffer.subarray(0, bytesRead));
  return {
    taskId,
    text: buffer.subarray(0, safeLength).toString("utf8"),
    offset: start,
    nextOffset: start + safeLength,
    endOfLog: start + safeLength >= size,
  };
}

export function searchLogText(
  taskId: string,
  content: string,
  options: LogSearchOptions = {},
): LogSearchResult {
  const lines = content.split("\n");
  const { search, context = 0, level, reverse, maxMatches } = options;
  const max = Math.max(1, Math.min(
    Number.isSafeInteger(maxMatches) ? Number(maxMatches) : MAX_SEARCH_MATCHES,
    MAX_SEARCH_MATCHES,
  ));
  const matches: string[] = [];
  let matchCount = 0;
  const targetLevel = level === "debug" ? /debug/i : level === "info" ? /info/i : level === "warn" ? /warn/i : level === "error" ? /error/i : null;
  for (let i = 0; i < lines.length; i++) {
    if (search && !lines[i]!.toLowerCase().includes(search.toLowerCase())) continue;
    if (targetLevel && !targetLevel.test(lines[i]!)) continue;
    matchCount += 1;
    if (matchCount <= max) {
      const start = Math.max(0, i - context);
      const end = Math.min(lines.length, i + context + 1);
      matches.push(lines.slice(start, end).join("\n"));
    }
  }
  const truncated = matchCount > max;
  if (reverse) matches.reverse();
  return { taskId, matches, matchCount, truncated };
}
