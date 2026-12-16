import assert from "node:assert/strict";
import { test } from "node:test";
import { createResizeScheduler, type TerminalSize } from "../src/tui/hooks/useTerminalSize.ts";

test("resize events are coalesced to the last size in the window", async () => {
  const applied: TerminalSize[] = [];
  const scheduler = createResizeScheduler((size) => applied.push(size), 20);

  scheduler.push({ columns: 100, rows: 30 });
  scheduler.push({ columns: 120, rows: 32 });
  scheduler.push({ columns: 140, rows: 40 });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(applied, [{ columns: 140, rows: 40 }]);
  scheduler.dispose();
});

test("disposing drops a pending resize", async () => {
  const applied: TerminalSize[] = [];
  const scheduler = createResizeScheduler((size) => applied.push(size), 20);

  scheduler.push({ columns: 100, rows: 30 });
  scheduler.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(applied, []);
});
