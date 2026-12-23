import assert from "node:assert/strict";
import { test } from "node:test";
import { safeUtf8PrefixLength } from "../src/utf8-truncate.ts";

test("keeps ASCII prefixes unchanged", () => {
  const buffer = Buffer.from("hello");
  assert.equal(safeUtf8PrefixLength(buffer, 3), 3);
  assert.equal(safeUtf8PrefixLength(buffer, 10), 5);
});

test("does not split a multi-byte code point at the cap", () => {
  const buffer = Buffer.from("你好");
  assert.equal(buffer.length, 6);
  assert.equal(safeUtf8PrefixLength(buffer, 4), 3, "second CJK char is excluded");
  assert.equal(safeUtf8PrefixLength(buffer, 5), 3, "a trailing continuation byte is excluded");
  assert.equal(safeUtf8PrefixLength(buffer, 6), 6);
});

test("does not split an emoji", () => {
  const buffer = Buffer.from("🙂x");
  assert.equal(safeUtf8PrefixLength(buffer, 2), 0);
  assert.equal(safeUtf8PrefixLength(buffer, 4), 4);
});
