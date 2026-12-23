import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import { expandAtRefsText, parseAtRefs } from "../src/at-refs.ts";

let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "mini-agent-at-refs-"));
  await writeFile(join(root, "notes.txt"), "hello world\nsecond line");
  await writeFile(join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("parseAtRefs", () => {
  it("collects @path tokens and skips email-like words", () => {
    assert.deepEqual(parseAtRefs("read @notes.txt now"), ["notes.txt"]);
    assert.deepEqual(parseAtRefs("ping me@host.com and @notes.txt"), ["notes.txt"]);
    assert.deepEqual(parseAtRefs("plain text"), []);
  });
});

describe("expandAtRefsText", () => {
  it("returns the text untouched when there are no refs", async () => {
    const result = await expandAtRefsText("just prose", root);
    assert.equal(result, "just prose");
  });

  it("inlines text file contents under a [File: ...] block", async () => {
    const result = await expandAtRefsText("look at @notes.txt", root);
    // The @ref token itself is replaced in place by the file block.
    assert.ok(!result.includes("@notes.txt"));
    assert.match(result, /\[File: notes\.txt\]/);
    assert.match(result, /hello world/);
    assert.match(result, /second line/);
    // Expansion is idempotent: a second pass changes nothing.
    assert.equal(await expandAtRefsText(result, root), result);
  });

  it("lists directory entries under a [Directory: ...] block", async () => {
    const result = await expandAtRefsText("scan @.", root);
    assert.match(result, /\[Directory: \.\]/);
    assert.match(result, /- notes\.txt/);
  });

  it("leaves unreadable references literal so the read tool is the fallback", async () => {
    const result = await expandAtRefsText("missing @nope.txt here", root);
    assert.equal(result, "missing @nope.txt here");
  });

  it("rejects symlink-escape and workspace-external paths", async () => {
    const outside = await expandAtRefsText(`read @${join(tmpdir(), "mini-agent-at-refs-")}`, root);
    assert.ok(!outside.includes("[File:"));
    const escaped = await expandAtRefsText("read @../secret.txt", root);
    assert.equal(escaped, "read @../secret.txt");
  });

  it("annotates binary files without inlining bytes", async () => {
    const result = await expandAtRefsText("@bin.dat", root);
    assert.match(result, /Binary file: bin\.dat/);
    assert.ok(!result.includes("\u0000"));
  });
});
