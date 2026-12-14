// Shared @ref parsing and prompt-side expansion.
//
// Mainstream agent CLIs (Claude Code @file/@folder, Gemini CLI at-mentions)
// expand @path tokens on the client before the model sees the prompt: file
// contents are inlined, directories are listed. Unreadable references stay
// literal in the text so the agent's read tool remains the fallback.
//
// Every user-typed prompt boundary funnels through `expandAtRefsText`:
// one-shot CLI (incl. detached goal/subagent workers), the TUI main prompt,
// mid-turn steering (`/now`, Ctrl+Enter), `/bg` task text, and the server
// message API. All path resolution goes through `resolveWorkspacePath`, so
// the workspace symlink-escape guards apply to expansions as well.

import { stat } from "node:fs/promises";
import {
  listWorkspaceDirectory,
  readWorkspaceFile,
  resolveWorkspacePath,
} from "./workspace.ts";

/** Path atom: letters (incl. CJK), digits, and common filename punctuation. */
const PATH_ATOM_RE = /[\p{L}\p{N}._/\\()+\-]+/uy;

export function isTokenStart(input: string, index: number): boolean {
  return index === 0 || /\s/.test(input[index - 1]!);
}

/** Read one @ref: first atom, then space-separated pieces that still look like a path. */
export function takeAtPath(input: string, start: number): string {
  const first = matchPathAtom(input, start);
  if (!first) return "";
  let end = start + first.length;

  while (end < input.length && isSpace(input[end]!)) {
    let next = end + 1;
    while (next < input.length && isSpace(input[next]!)) next++;
    const atom = matchPathAtom(input, next);
    if (!atom || !isPathContinuation(atom)) break;
    end = next + atom.length;
  }

  return input.slice(start, end);
}

function matchPathAtom(input: string, start: number): string {
  if (start >= input.length) return "";
  PATH_ATOM_RE.lastIndex = start;
  const match = PATH_ATOM_RE.exec(input);
  return match && match.index === start ? match[0] : "";
}

/** Continue after a space only for filename-like pieces, not English words. */
function isPathContinuation(atom: string): boolean {
  return /[./\\()+]|\P{ASCII}/u.test(atom);
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}


/**
 * Collect every @path token; skip email-like word@word. Exported so the TUI
 * composer's file autocomplete and the prompt expansion stay token-for-token
 * compatible.
 */
export function parseAtRefs(input: string): string[] {
  const refs: string[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== "@" || !isTokenStart(input, i)) continue;
    const path = takeAtPath(input, i + 1);
    if (path) refs.push(path);
    i += path.length;
  }
  return refs;
}

type AtRefSpan = {
  /** Index of the "@" in the input. */
  start: number;
  /** The path text after "@", excluding the "@" itself. */
  path: string;
};

/** Collect every @path span with its position; skip email-like word@word. */
export function parseAtRefSpans(input: string): AtRefSpan[] {
  const spans: AtRefSpan[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== "@" || !isTokenStart(input, i)) continue;
    const path = takeAtPath(input, i + 1);
    if (path) spans.push({ start: i, path });
    i += path.length;
  }
  return spans;
}

/**
 * Expand @file/@folder references in prompt text.
 *
 * Each resolvable "@ref" span is replaced in place with its inline content
 * (idempotent — Gemini CLI atFileProcessor style): re-running the expansion
 * on already-expanded text changes nothing. Unreadable references keep
 * their literal "@ref" span so the agent's read tool remains the fallback.
 */
export async function expandAtRefsText(text: string, cwd: string): Promise<string> {
  const spans = parseAtRefSpans(text);
  if (spans.length === 0) return text;

  const seen = new Set<string>();
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (seen.has(span.path)) continue;
    seen.add(span.path);

    const resolved = await resolveWorkspacePath(cwd, span.path);
    if (!resolved.ok) continue;

    let kind: "file" | "dir";
    try {
      kind = (await stat(resolved.realTarget)).isDirectory() ? "dir" : "file";
    } catch {
      continue;
    }

    let replacement: string;
    if (kind === "dir") {
      let listing: Awaited<ReturnType<typeof listWorkspaceDirectory>>;
      try {
        listing = await listWorkspaceDirectory(cwd, resolved.relative);
      } catch {
        continue;
      }
      const lines = listing.entries.map((entry) => `- ${entry.path}${entry.type === "dir" ? "/" : ""}`);
      if (listing.truncated) lines.push(`... (listing truncated)`);
      replacement = `[Directory: ${resolved.relative || "."}]
${lines.join("\n")}`;
    } else {
      let preview: Awaited<ReturnType<typeof readWorkspaceFile>>;
      try {
        preview = await readWorkspaceFile(cwd, resolved.relative);
      } catch {
        continue;
      }
      if (preview.binary) {
        const label = preview.kind === "image" ? "Image file" : "Binary file";
        replacement = `[${label}: ${preview.path || "."} (${preview.size} bytes)]`;
      } else {
        const block: string[] = [`[File: ${preview.path || "."}]`, "\`\`\`"];
        if (preview.content) block.push(preview.content);
        block.push("\`\`\`");
        if (preview.truncated || !preview.eof) {
          block.push(`(truncated; ${preview.size} bytes total — use the read tool for the full file)`);
        }
        replacement = block.join("\n");
      }
    }

    // Splice the replacement directly where the "@ref" token stood, so the
    // result is idempotent: expanding twice changes nothing further.
    out += text.slice(cursor, span.start) + replacement;
    cursor = span.start + 1 + span.path.length;
  }
  out += text.slice(cursor);
  return out;
}
