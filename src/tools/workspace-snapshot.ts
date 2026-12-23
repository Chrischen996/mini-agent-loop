import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isIgnoredName, resolveWorkspacePath } from "../workspace.ts";
import { GitWorkflow } from "../git/workflow.ts";
import type { Tool, ToolResult } from "./types.ts";

export type WorkspaceSnapshotArgs = {
  cwd?: string;
};

const MAX_SNAPSHOT_CHARS = 1500;
const MAX_TOP_ENTRIES = 40;
const MAX_SUB_ENTRIES = 12;

function trim(text: string): string {
  if (text.length <= MAX_SNAPSHOT_CHARS) return text;
  const marker = "\n[... snapshot truncated ...]\n";
  const available = MAX_SNAPSHOT_CHARS - marker.length;
  const head = Math.ceil(available * 0.7);
  const tail = available - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

function parsePackageScripts(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { scripts?: unknown };
    if (!parsed.scripts || typeof parsed.scripts !== "object" || Array.isArray(parsed.scripts)) return [];
    return Object.keys(parsed.scripts).sort().slice(0, 30);
  } catch {
    return [];
  }
}

export async function generateWorkspaceSnapshot(cwd: string): Promise<string> {
  const lines: string[] = [];
  try {
    const status = await new GitWorkflow(cwd).status();
    lines.push(
      `git: ${status.branch || "(detached)"} ${status.head.slice(0, 7)} | staged=${status.staged} unstaged=${status.unstaged} untracked=${status.untracked}`,
    );
  } catch {
    lines.push("git: unavailable");
  }

  const resolved = await resolveWorkspacePath(cwd, "");
  if (resolved.ok) {
    const realCwd = resolved.realCwd;
    const top = await readdir(realCwd, { withFileTypes: true });
    const visible = top.filter((entry) => !isIgnoredName(entry.name)).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of visible.slice(0, MAX_TOP_ENTRIES)) {
      const suffix = entry.isDirectory() ? "/" : "";
      lines.push(`${entry.name}${suffix}`);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        try {
          const children = await readdir(path.join(realCwd, entry.name), { withFileTypes: true });
          const shown = children
            .filter((child) => !isIgnoredName(child.name))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, MAX_SUB_ENTRIES)
            .map((child) => `  ${child.name}${child.isDirectory() ? "/" : ""}`);
          lines.push(...shown);
          if (children.length > MAX_SUB_ENTRIES) lines.push(`  ... +${children.length - MAX_SUB_ENTRIES} more`);
        } catch {
          // Ignore unreadable directories in the snapshot.
        }
      }
    }
    if (visible.length > MAX_TOP_ENTRIES) lines.push(`... +${visible.length - MAX_TOP_ENTRIES} more top-level entries`);
  }

  const packageText = await readFile(path.join(cwd, "package.json"), "utf8").catch(() => undefined);
  if (packageText) {
    const scripts = parsePackageScripts(packageText);
    if (scripts.length) lines.push(`scripts: ${scripts.join(", ")}`);
  }
  return trim(lines.join("\n"));
}

export function snapshotSection(snapshot: { generatedAt: number; content: string }): string {
  return [
    "### Workspace Snapshot",
    `Generated: ${new Date(snapshot.generatedAt).toISOString()}`,
    "This snapshot reflects the workspace at session start. Read current files before editing.",
    snapshot.content,
  ].join("\n");
}

export function createWorkspaceSnapshotTool(cwd: string): Tool<WorkspaceSnapshotArgs> {
  return {
    name: "workspace_snapshot",
    displayName: "Workspace Snapshot",
    description: "Generate a deterministic workspace snapshot for session start (git status, two-level directories, package script names).",
    annotations: { readOnlyHint: true, idempotentHint: true },
    capabilities: { readWorkspace: true },
    parameters: {
      type: "object",
      properties: {
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
    async execute(args, _signal, execution): Promise<ToolResult> {
      const target = args.cwd || execution?.cwd || cwd;
      return { content: await generateWorkspaceSnapshot(target) };
    },
  };
}
