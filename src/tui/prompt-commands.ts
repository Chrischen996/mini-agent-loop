// Claude-Code-style template commands: user-defined prompt templates.
//
// Each `.md` file under `.mini-agent/commands/` (or the project-local
// `commands/` directory passed in) becomes a slash command whose name is the
// file name. The body is a prompt template:
//
//   - the first `---` frontmatter block may carry `description: ...`;
//   - `$ARGUMENTS` — the full argument string after the command name;
//   - `$1`, `$2`, ... — positional arguments (whitespace-split);
//   - `${BASH:cmd}` — inline shell output, captured with runChildProcess
//     lifecycle policy (timeout, non-zero exit reported, never fatal).
//
// The TUI cascade routes a matching `/name` to a plain agent turn carrying the
// expanded template — same shape as `/init`'s plan-turn override, so no new
// turn channel is needed.
//
// A per-session cache (mtime-keyed directory scan) avoids re-reading files on
// every submission while still picking up edits made between submissions.

import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CommandDef } from "./slash-commands.ts";

export type PromptCommand = {
  name: string;
  description: string;
  body: string;
};

export type PromptCommandExpansion = {
  command: PromptCommand;
  /** The expanded template, ready to submit as a plain agent prompt. */
  prompt: string;
  args: string[];
};

export const PROMPT_COMMANDS_DIR = ".mini-agent/commands";

/** Default location: `.mini-agent/commands` inside the session cwd. */
export function promptCommandsDir(cwd: string): string {
  return join(cwd, PROMPT_COMMANDS_DIR);
}

/** Split an optional frontmatter block from a template body. */
function splitFrontmatter(raw: string): { description: string; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { description: "", body: raw.trim() };
  const frontmatter = match[1] ?? "";
  const descriptionLine = frontmatter
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("description:"));
  return {
    description: descriptionLine?.slice("description:".length).trim() ?? "",
    body: (match[2] ?? "").trim(),
  };
}

/** Load and validate every template file in `dir`; a missing dir is not an error. */
export async function loadPromptCommands(dir: string): Promise<PromptCommand[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const commands: PromptCommand[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".md")) continue;
    const name = entry.slice(0, -3);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) continue;
    try {
      const raw = await readFile(join(dir, entry), "utf8");
      const { description, body } = splitFrontmatter(raw);
      if (!body) continue;
      commands.push({ name, description: description || `Custom prompt from ${entry}`, body });
    } catch {
      // An unreadable file is skipped; the template simply is not available.
    }
  }
  return commands;
}

/** Directory mtime, to key the per-session template cache. */
async function dirMtime(dir: string): Promise<number> {
  try {
    return (await stat(dir)).mtimeMs;
  } catch {
    return 0;
  }
}

type CacheEntry = { mtime: number; commands: PromptCommand[]; dir: string };
let promptCommandsCache: CacheEntry | null = null;

/**
 * Load templates for `cwd` with a small cache keyed on directory mtime.
 * The cache is intentionally process-global: template edits are rare and the
 * cost is one `stat` per submission.
 */
export async function loadPromptCommandsForCwd(
  cwd: string,
  overrideDir?: string,
): Promise<PromptCommand[]> {
  const dir = overrideDir ?? promptCommandsDir(cwd);
  const mtime = await dirMtime(dir);
  if (promptCommandsCache?.mtime === mtime && promptCommandsCache.dir === dir) {
    return promptCommandsCache.commands;
  }
  const commands = await loadPromptCommands(dir);
  promptCommandsCache = { mtime, commands, dir };
  return commands;
}

/** Capture one short shell command's stdout, capped so a runaway command cannot poison the prompt. */
export async function expandBashDirectives(
  body: string,
  cwd: string,
  timeoutMs = 10_000,
): Promise<string> {
  const matches = [...body.matchAll(/\$\{BASH:([\s\S]+?)\}/g)];
  if (matches.length === 0) return body;
  let result = body;
  for (const match of matches) {
    const command = (match[1] ?? "").trim();
    let output = "";
    if (command) {
      try {
        output = await captureShell(command, cwd, timeoutMs);
      } catch (error) {
        output = `(bash directive failed: ${error instanceof Error ? error.message : String(error)})`;
      }
    }
    result = result.replace(match[0], output);
  }
  return result;
}

const MAX_BASH_DIRECTIVE_OUTPUT = 16_384;

function captureShell(command: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const finish = (error?: Error, code?: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else if (code !== 0) reject(new Error(`exited with code ${code ?? "unknown"}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}`));
      else resolve((stdout || stderr).trimEnd().slice(0, MAX_BASH_DIRECTIVE_OUTPUT));
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(undefined, code));
  });
}

/**
 * Expand `$ARGUMENTS` / `$1..$n` and `${BASH:...}` in a template body.
 * The shell layer is awaited so the expansion is complete before the turn starts.
 */
export async function expandPromptCommand(
  command: PromptCommand,
  argText: string,
  cwd: string,
): Promise<PromptCommandExpansion> {
  const args = argText.trim().length === 0 ? [] : argText.trim().split(/\s+/);
  const substitute = (body: string): string =>
    body
      .replace(/\$ARGUMENTS/g, argText.trim())
      .replace(/\$(\d+)/g, (_, index: string) => args[Number(index) - 1] ?? "");
  const prompt = await expandBashDirectives(substitute(command.body), cwd);
  return { command, prompt, args };
}

/** Match a template name in `trimmed`; returns the command and raw args text. */
export function matchPromptCommand(
  commands: readonly PromptCommand[],
  trimmed: string,
): { command: PromptCommand; args: string } | null {
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = (match[1] ?? "").toLowerCase();
  const command = commands.find((entry) => entry.name === name);
  if (!command) return null;
  return { command, args: (match[2] ?? "").trim() };
}

/** Command palette / `/help` entries for loaded templates. */
export function promptCommandDefs(commands: readonly PromptCommand[]): CommandDef[] {
  return commands.map((command) => ({
    name: command.name,
    usage: `/${command.name} [args]`,
    description: command.description,
  }));
}

/**
 * Match and fully expand a `/name args` line against loaded templates.
 * Returns the expansion with its `prompt` filled in when the name is a
 * template; `null` when the input is not a known template command.
 *
 * Names that collide with built-in slash commands never resolve to a
 * template — built-ins keep priority across the whole cascade.
 */
export async function expandKnownPromptCommand(
  commands: readonly PromptCommand[],
  trimmed: string,
  cwd: string,
  builtinNames?: ReadonlySet<string>,
): Promise<PromptCommandExpansion | null> {
  const matched = matchPromptCommand(commands, trimmed);
  if (!matched) return null;
  if (builtinNames?.has(matched.command.name)) return null;
  return expandPromptCommand(matched.command, matched.args, cwd);
}
