/**
 * Load `.env` before any startup decision reads `process.env`.
 *
 * This module must be imported first from the TUI entry, ahead of
 * `early-stdin.ts`. Both `early-stdin` and the layout resolver read env vars at
 * module-evaluation time; `MINI_AGENT_TUI_LAYOUT` living in `.env` used to be
 * ignored because the LLM config only loaded the file much later (on the first
 * `loadLlmConfigFromEnv`). Keeping the load in its own leaf module makes the
 * ordering explicit and testable instead of an accident of import order.
 */

import { loadDotEnvFile } from "../env-file.ts";

loadDotEnvFile();
