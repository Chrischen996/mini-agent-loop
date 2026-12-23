import assert from "node:assert/strict";
import { test } from "node:test";
import { createBoundedOutput } from "../src/bounded-output.ts";

test("returns small output unchanged", () => {
  const capture = createBoundedOutput(100);
  capture.push(Buffer.from("hello "));
  capture.push(Buffer.from("world"));
  assert.equal(capture.text(), "hello world");
  assert.equal(capture.truncated, false);
});

test("keeps both the head and the tail of a flood", () => {
  const capture = createBoundedOutput(100);
  capture.push(Buffer.from("START\n"));
  capture.push(Buffer.from("x".repeat(10_000)));
  capture.push(Buffer.from("\nEND-ERROR"));

  const text = capture.text();
  assert.equal(capture.truncated, true);
  assert.match(text, /^START/);
  assert.match(text, /END-ERROR$/);
  assert.match(text, /bytes omitted/);
});

test("does not split a multi-byte character at either seam", () => {
  const capture = createBoundedOutput(20);
  capture.push(Buffer.from("你".repeat(100)));
  const text = capture.text();
  assert.equal(text.includes("\uFFFD"), false);
  assert.equal(capture.truncated, true);
});
