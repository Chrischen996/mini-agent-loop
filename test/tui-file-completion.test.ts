// File-candidate completion for the `@` / slash-command pickers.
//
// These cases lived in `tui-file-refs.test.ts` until `src/tui/file-refs.ts`
// (a byte-for-byte duplicate of this module) was removed. The production
// autocomplete paths import `file-completion.ts`, so the coverage now lives
// with the implementation it actually exercises.

import { test } from "node:test";
import { deepStrictEqual, ok } from "node:assert";
import { mkdir, writeFile, rm } from "node:fs/promises";
import * as nodePath from "node:path";
import { listCandidates } from "../src/tui/file-completion.ts";

function makeFixtures(base: string) {
  return {
    base,
    async setup() {
      await rm(this.base, { recursive: true, force: true });
      await mkdir(nodePath.join(this.base, "src", "tui"), { recursive: true });
      await writeFile(nodePath.join(this.base, "README.md"), "hello");
      await writeFile(nodePath.join(this.base, "src", "index.ts"), "");
      await writeFile(nodePath.join(this.base, "src", "tui", "App.tsx"), "");
      await writeFile(nodePath.join(this.base, "src", "tui", "state.ts"), "");
    },
    async teardown() {
      await rm(this.base, { recursive: true, force: true });
    },
  };
}

test("listCandidates returns files in cwd root", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-a"));
  await f.setup();
  try {
    const result = await listCandidates(f.base, "");
    ok(result.includes("README.md"), "should include README.md");
    ok(result.includes("src/"), "should include src/ directory");
  } finally {
    await f.teardown();
  }
});

test("listCandidates filters by prefix", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-b"));
  await f.setup();
  try {
    const result = await listCandidates(f.base, "s");
    ok(result.includes("src/"), "should include src/ matching prefix 's'");
    ok(!result.includes("README.md"), "should exclude README.md not matching 's'");
  } finally {
    await f.teardown();
  }
});

test("listCandidates lists directory contents", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-c"));
  await f.setup();
  try {
    const result = await listCandidates(f.base, "src/");
    ok(result.includes("src/tui/"), "should include src/tui/ subdirectory");
    ok(result.includes("src/index.ts"), "should include src/index.ts");
  } finally {
    await f.teardown();
  }
});

test("listCandidates recursive match: @App hits src/tui/App.tsx", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-d"));
  await f.setup();
  try {
    const result = await listCandidates(f.base, "App");
    ok(result.includes("src/tui/App.tsx"), "should recursively match src/tui/App.tsx");
  } finally {
    await f.teardown();
  }
});

test("listCandidates on non-existent dir returns empty", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-e"));
  await f.setup();
  try {
    const result = await listCandidates(f.base, "nonexistent/");
    deepStrictEqual(result, []);
  } finally {
    await f.teardown();
  }
});

test("listCandidates hides dotfiles unless the fragment opts in", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-f"));
  await f.setup();
  try {
    await writeFile(nodePath.join(f.base, ".env"), "");
    const hidden = await listCandidates(f.base, "");
    ok(!hidden.includes(".env"), "dotfile hidden for an empty fragment");
    const explicit = await listCandidates(f.base, ".e");
    ok(explicit.includes(".env"), "dotfile visible when the fragment starts with a dot");
  } finally {
    await f.teardown();
  }
});

test("listCandidates caps a directory listing at 20 entries", async () => {
  const f = makeFixtures(nodePath.resolve("test/fixtures/file-completion-g"));
  await f.setup();
  try {
    for (let index = 0; index < 25; index += 1) {
      await writeFile(nodePath.join(f.base, `entry-${String(index).padStart(2, "0")}.txt`), "");
    }
    const result = await listCandidates(f.base, "entry-");
    ok(result.length <= 20, `expected at most 20 candidates, got ${result.length}`);
    ok(result.length > 0, "expected some candidates");
  } finally {
    await f.teardown();
  }
});
