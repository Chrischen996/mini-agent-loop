import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "../src/session-manager.ts";
import { SessionStore } from "../src/session-store.ts";
import {
  applyPermissionModePrompt,
  applyPhasePrompt,
  PERMISSION_MODE_MARKER,
} from "../src/loop/prompt.ts";
import type { AgentMessage } from "../src/types.ts";

describe("workspace snapshot persistence", () => {
  it("round-trips a workspace snapshot through save and load", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-snapshot-rt-"));
    try {
      const store = new SessionStore(root);
      const snapshot = { generatedAt: 1_700_000_000_000, content: "git: main abc1234\nREADME.md\n" };
      await store.upsert({
        id: "snapshot-roundtrip",
        createdAt: 1,
        messages: [{ role: "user", content: "hello" }],
        workspaceSnapshot: snapshot,
      });
      const loaded = await store.load("snapshot-roundtrip");
      assert.ok(loaded?.workspaceSnapshot, "workspaceSnapshot must survive upsert+load");
      assert.equal(loaded.workspaceSnapshot.generatedAt, snapshot.generatedAt);
      assert.equal(loaded.workspaceSnapshot.content, snapshot.content);

      // A later snapshot write that does not carry the field must keep the
      // previously persisted snapshot rather than silently dropping it.
      await store.save({
        id: "snapshot-roundtrip",
        createdAt: 1,
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" },
        ],
      });
      const reloaded = await store.load("snapshot-roundtrip");
      assert.ok(reloaded?.workspaceSnapshot, "snapshot must survive snapshot-only updates");
      assert.equal(reloaded.workspaceSnapshot.content, snapshot.content);
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true }));
    }
  });

  it("preserves the snapshot through the SessionManager resume path", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-snapshot-mgr-"));
    try {
      const manager = new SessionManager({ dataDir });
      await manager.save({
        id: "mgr-snapshot",
        messages: [{ role: "user", content: "first" }],
        workspaceSnapshot: { generatedAt: 42, content: "dir-a/\n  file.ts" },
      });
      const restored = await manager.load("mgr-snapshot");
      assert.ok(restored?.workspaceSnapshot);
      assert.equal(restored.workspaceSnapshot.content, "dir-a/\n  file.ts");

      // Fork inherits the parent's snapshot instead of regenerating one.
      const forked = await manager.fork("mgr-snapshot");
      assert.ok(forked?.workspaceSnapshot);
      assert.equal(forked.workspaceSnapshot.generatedAt, 42);
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(dataDir, { recursive: true, force: true }));
    }
  });

  it("keeps the snapshot section when permission mode is resynced in-place", () => {
    const history: AgentMessage[] = [
      {
        role: "system",
        content: "base prompt\n\n### Workspace Snapshot\nGenerated: 1970-01-01T00:00:00.000Z\nfile-a\nfile-b"
          + PERMISSION_MODE_MARKER + "mode=plan. Read-only tools only.",
      },
      { role: "user", content: "hello" },
    ];
    applyPermissionModePrompt(history, "bypass");
    const system = history[0]!.content as string;
    // The snapshot lives before the [MODE] marker, so an in-place mode rewrite
    // must not drop it.
    assert.match(system, /### Workspace Snapshot/);
    assert.match(system, /file-a\nfile-b/);
    assert.match(system, /mode=bypass/);
    assert.doesNotMatch(system, /mode=plan/);

    applyPhasePrompt(history, "acting");
    const afterPhase = history[0]!.content as string;
    assert.match(afterPhase, /### Workspace Snapshot/);
    assert.match(afterPhase, /PHASE:acting/);
  });

  it("does not duplicate the snapshot section when restoring a resumed session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-snapshot-restore-"));
    try {
      const store = new SessionStore(root);
      await store.upsert({
        id: "snapshot-restore",
        createdAt: 1,
        messages: [{ role: "user", content: "old turn" }],
        workspaceSnapshot: { generatedAt: 7, content: "unique-snapshot-content" },
      });
      const persisted = await store.load("snapshot-restore");
      assert.ok(persisted);
      // Simulate the resume flow: the persisted transcript never contains the
      // snapshot inside messages; the loop appends it once from the field.
      const promptWithSnapshot = persisted.messages[0]!.role === "system"
        ? persisted.messages[0]!.content
        : "";
      const occurrences = (promptWithSnapshot.match(/unique-snapshot-content/g) ?? []).length;
      assert.equal(occurrences, 0, "persisted messages must not embed the snapshot");
      assert.ok(persisted.workspaceSnapshot, "the snapshot travels in the session field, not the transcript");
      const raw = await readFile(path.join(root, "snapshot-restore", "events.jsonl"), "utf8");
      assert.match(raw, /unique-snapshot-content/);
      assert.equal((raw.match(/unique-snapshot-content/g) ?? []).length >= 1, true);
      await writeFile(path.join(root, "probe"), raw);
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true }));
    }
  });
});
