/**
 * Minimal `.env` loader.
 *
 * This is a leaf module with no imports of its own so it can run before the
 * rest of the module graph. That matters: the TUI resolves its layout (and
 * other env-driven startup decisions) at module-evaluation time, while the
 * LLM config only loads `.env` later. Without an early load, a
 * `MINI_AGENT_TUI_LAYOUT` written in `.env` was silently ignored.
 *
 * Existing `process.env` entries always win, so an exported variable or an
 * inline `VAR=value npm run tui` override is never clobbered.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Load KEY=VALUE pairs from a `.env` file into `process.env` (no overwrite). */
export function loadDotEnvFile(
  filePath: string = path.join(process.cwd(), ".env"),
): void {
  if (!existsSync(filePath)) return;

  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eq = line.indexOf("=");
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
