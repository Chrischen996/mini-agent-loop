import {
  findExactModelReferenceMatch,
  getAllModels,
  searchModels,
  type LlmGatewayProtocol,
  type ModelRef,
} from "../models.ts";
import type { ModelSwitchOverrides } from "../llm/index.ts";
import type { AcMode } from "./input-utils.ts";
import { ADD_CUSTOM_MODEL_ROW, isAddCustomModelRow, type ModelPickerSection } from "./model-picker.ts";

function parseGatewayProtocol(value: string | undefined): LlmGatewayProtocol | undefined {
  if (value === "openai-compatible" || value === "openai" || value === "chat") return "openai-compatible";
  if (value === "openai-responses" || value === "responses") return "openai-responses";
  if (value === "anthropic-messages" || value === "anthropic" || value === "messages") return "anthropic-messages";
  return undefined;
}

export type ModelCommand = {
  reference: string;
  overrides: ModelSwitchOverrides;
};

export function looksLikeUrl(token: string): boolean {
  return /^https?:\/\//i.test(token);
}

/**
 * Parse `/model` arguments.
 *
 * Supported forms:
 * - `/model xai/grok-3`
 * - `/model xai/grok-3 https://gateway.example/v1 sk-...`
 * - `/model xai/grok-3 --base-url URL --api-key KEY`
 * - `/model xai/grok-3 --api-key-env ENV`
 * - `/model anthropic/claude-sonnet-4-6 https://gw.example/v1 sk --protocol openai|responses|anthropic`
 *
 * Positional URL / key tokens are stripped from the model reference so they
 * never participate in picker filtering.
 */
export function parseModelCommand(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelCommand {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const positional: string[] = [];
  const overrides: ModelSwitchOverrides = {};

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--base-url") {
      const value = tokens[++index];
      if (value) overrides.baseUrl = value;
      continue;
    }
    if (token === "--api-key") {
      const value = tokens[++index];
      if (value) overrides.apiKey = value;
      continue;
    }
    if (token === "--api-key-env") {
      const envName = tokens[++index];
      if (envName && env[envName]) overrides.apiKey = env[envName];
      continue;
    }
    if (token === "--protocol") {
      const protocol = parseGatewayProtocol(tokens[++index]);
      if (protocol) overrides.protocol = protocol;
      continue;
    }
    positional.push(token);
  }

  let reference = "";
  for (const token of positional) {
    if (!reference && !looksLikeUrl(token)) {
      reference = token;
      continue;
    }
    if (looksLikeUrl(token)) {
      overrides.baseUrl ??= token;
      continue;
    }
    if (!overrides.apiKey) overrides.apiKey = token;
  }

  return { reference, overrides };
}

/** Extract the model needle from a picker or `/model` input. */
export function modelSearchQuery(raw: string): string {
  return parseModelCommand(raw.replace(/^\/model\s*/i, "")).reference;
}

export function hasGatewayOverrides(overrides: ModelSwitchOverrides): boolean {
  return Boolean(overrides.baseUrl && overrides.apiKey);
}

/**
 * Enter should submit the typed `/model` line when it already names a model
 * (or includes a gateway/key). Otherwise keep the picker-selection behavior.
 */
export function shouldSubmitTypedModelCommand(rawInput: string, models = getAllModels()): boolean {
  const parsed = parseModelCommand(rawInput.replace(/^\/model\s*/i, ""));
  if (!parsed.reference) return false;
  if (parsed.overrides.baseUrl || parsed.overrides.apiKey || parsed.overrides.protocol) return true;
  const match = findExactModelReferenceMatch(parsed.reference, models);
  return Boolean(match?.model && !match.ambiguous);
}

/**
 * Normalize what the model picker holds into a submittable `/model` command.
 *
 * While the picker is open the prompt holds the bare query so the empty field
 * can show its `Search models` hint. Enter on a typed reference
 * must still switch the model instead of sending that reference to the model as
 * a prompt.
 */
export function modelCommandFromPickerInput(rawInput: string): string {
  const value = rawInput.trim();
  if (!value) return value;
  return /^\/model(?:\s|$)/i.test(value) ? value : `/model ${value}`;
}

/**
 * Decide whether a submitted `/model ref` must force the credential form.
 *
 * Any `/model ref` that reaches the submit handler is treated as a catalog-side
 * selection and forces re-entering the API key, EXCEPT when it was explicitly
 * submitted while the model picker was showing the configured side. The
 * configured side normally short-circuits before submission (its Enter path
 * activates a saved profile directly), but a catalog Tab-completion clears the
 * picker before Enter, so the submit handler can no longer tell
 * "Tab-completed from the catalog" apart from "typed at the idle prompt" - both
 * re-enter the key. Only a live configured-section picker submission keeps
 * saved-profile reuse.
 *
 * @param acMode        Live autocomplete mode at submit time (null after Tab).
 * @param pickerSection Current picker section ("configured" | "catalog").
 */
export function modelSubmitNeedsSetup(acMode: AcMode, pickerSection: ModelPickerSection): boolean {
  const fromConfigured = acMode === "model-picker" && pickerSection === "configured";
  return !fromConfigured;
}

/** Search model-picker candidates using the shared catalog search semantics. */
export function filterModelsByQuery(query: string, models: ModelRef[]): ModelRef[] {
  return searchModels(query, models);
}

export function modelChoices(query = "", models = getAllModels()): {
  references: string[];
  contextWindows: Record<string, number>;
} {
  const filtered = filterModelsByQuery(query, models);
  const references = filtered.map((model) => `${model.provider}/${model.id}`);
  const contextWindows = Object.fromEntries(
    filtered.map((model) => [`${model.provider}/${model.id}`, model.contextWindow]),
  );
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery || isAddCustomModelRow(normalizedQuery) || ADD_CUSTOM_MODEL_ROW.includes(normalizedQuery)) {
    references.unshift(ADD_CUSTOM_MODEL_ROW);
  }
  return { references, contextWindows };
}
