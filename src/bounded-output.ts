import { safeUtf8PrefixLength } from "./utf8-truncate.ts";

/**
 * Byte-bounded stdout/stderr capture that keeps both ends of a flood.
 *
 * Keeping only the head loses the build/test error at the end; keeping only
 * the tail loses the command/header context. Half the budget goes to the
 * head and half to the tail, with an explicit omission marker in between.
 */
export type BoundedOutput = {
  push(chunk: Buffer): void;
  text(): string;
  readonly truncated: boolean;
  readonly bytes: number;
};

export function createBoundedOutput(maxBytes: number): BoundedOutput {
  const budget = Math.max(2, maxBytes);
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  const head: Buffer[] = [];
  const tail: Buffer[] = [];
  let headBytes = 0;
  let tailBytes = 0;
  let totalBytes = 0;

  const appendTail = (chunk: Buffer): void => {
    tail.push(chunk);
    tailBytes += chunk.length;
    while (tail.length > 1 && tailBytes - tail[0]!.length >= tailBudget) {
      tailBytes -= tail.shift()!.length;
    }
    if (tailBytes > tailBudget) {
      const excess = tailBytes - tailBudget;
      tail[0] = tail[0]!.subarray(excess);
      tailBytes -= excess;
    }
  };

  return {
    push(chunk) {
      if (chunk.length === 0) return;
      totalBytes += chunk.length;
      let rest = chunk;
      if (headBytes < headBudget) {
        const end = safeUtf8PrefixLength(rest, headBudget - headBytes);
        if (end > 0) {
          head.push(rest.subarray(0, end));
          headBytes += end;
          rest = rest.subarray(end);
        }
      }
      if (rest.length > 0) appendTail(rest);
    },
    text() {
      const headText = Buffer.concat(head).toString("utf8");
      if (totalBytes <= budget) {
        return headText + Buffer.concat(tail).toString("utf8");
      }
      let tailBuffer = Buffer.concat(tail);
      // The ring starts wherever the byte budget landed; skip a partial
      // multi-byte code point at the seam.
      let start = 0;
      while (start < tailBuffer.length && (tailBuffer[start]! & 0xc0) === 0x80) start += 1;
      tailBuffer = tailBuffer.subarray(start);
      const omitted = Math.max(0, totalBytes - headBytes - tailBytes + start);
      return `${headText}\n… [${omitted} bytes omitted] …\n${tailBuffer.toString("utf8")}`;
    },
    get truncated() {
      return totalBytes > budget;
    },
    get bytes() {
      return totalBytes;
    },
  };
}
