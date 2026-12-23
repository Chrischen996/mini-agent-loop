import { SLASH_COMMANDS, type CommandDef } from "./slash-commands.ts";
import { extractFileAcTrigger, type AcMode, type FileAcTrigger } from "./input-utils.ts";
import { modelSearchQuery, parseModelCommand } from "./model-command.ts";
import type { ModelPickerSection } from "./model-picker.ts";

export const STICKY_AC_MODES = new Set<AcMode>(["model-setup", "custom-model-setup", "profile-name", "profile-list", "role-setup", "effort-picker", "workspace-diff-files"]);
export const PICKER_AC_MODES = new Set<AcMode>([
  "file",
  "command",
  "model",
  "model-picker",
  "session-list",
  "resume-messages",
  "background-task-list",
  "background-task-actions",
  "workspace-diff-files",
]);

export function isStickyAcMode(mode: AcMode): boolean {
  return STICKY_AC_MODES.has(mode);
}

export function isPickerAcMode(mode: AcMode): boolean {
  return PICKER_AC_MODES.has(mode);
}

export function isOverlayAcMode(mode: AcMode): boolean {
  return isStickyAcMode(mode) || isPickerAcMode(mode);
}

/** Profile list keeps its own selectedIndex; other overlays share acIndex. */
export function currentAutocompleteNavIndex(
  acMode: AcMode,
  acIndex: number,
  profileSelectedIndex = 0,
): number {
  return acMode === "profile-list" ? profileSelectedIndex : acIndex;
}

/** Wrap around a list; empty lists stay at 0. */
export function nextWrappedIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (index + delta % length + length) % length;
}

/** Clamp to `[0, length-1]`; empty lists stay at 0. */
export function nextClampedIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index + delta));
}

/** `/cmd` with no space yet — the command palette trigger. */
export function isCommandPaletteInput(input: string): boolean {
  return /^\/[^/\s]*$/.test(input);
}

/** Bare session commands open the saved-session picker after the command is complete. */
export function sessionListCommand(input: string): "resume" | "sessions" | null {
  const match = input.trim().match(/^(\/?resume|\/sessions)$/i);
  if (!match) return null;
  return match[1]!.replace(/^\//, "").toLowerCase() as "resume" | "sessions";
}

/**
 * Stable snapshot for the autocomplete overlay, safe to use as a
 * `useSyncExternalStore` selector input at the top of the session view.
 *
 * Plain-typed text (no command/file/model/session trigger active) yields a
 * constant marker so a keystroke never re-renders the parent. Once a trigger
 * is present (a `/` command, an `@` file, a `/model` query, or a bare
 * session command) the full input is returned so the candidate lists track
 * the user's typing.
 *
 * `acMode`-aware: the `model-picker` sticky mode owns the field and filters a
 * BARE query (set via `openModelPicker`, no `/model` prefix), so the full text
 * must be returned there too or live search would freeze.
 */
export function autocompleteTriggerKey(input: string, acMode: AcMode = null): string {
  // An open overlay/picker owns the field: its text filters or navigates it
  // (e.g. typing to abandon the `resume-messages` picker), so track it live.
  if (acMode !== null) return input;
  if (sessionListCommand(input)) return input;
  if (isCommandPaletteInput(input)) return input;
  if (extractInlineModelQuery(input) !== null) return input;
  if (extractFileAcTrigger(input)) return input;
  return "";
}

export function matchSlashCommands(
  input: string,
  commands: readonly CommandDef[] = SLASH_COMMANDS,
): CommandDef[] {
  const typed = (input.startsWith("/") ? input.slice(1) : input).toLowerCase();
  return commands.filter((command) => command.name.startsWith(typed));
}

/** A fully typed slash command should submit instead of reopening its picker. */
export function isExactSlashCommand(
  input: string,
  commandName: string,
  argumentCandidates?: readonly string[],
): boolean {
  const value = input.trim().toLowerCase();
  const name = commandName.trim().toLowerCase();
  if (value === `/${name}`) return true;
  if (!argumentCandidates || argumentCandidates.length === 0) return false;
  const prefix = `/${name}`;
  if (!value.startsWith(`${prefix} `)) return false;
  const argument = value.slice(prefix.length).trim();
  return argumentCandidates.some((candidate) => candidate.trim().toLowerCase() === argument);
}

/**
 * Query for an inline `/model …` line.
 * Returns `null` when the input is not a model command (bare `/model` is
 * handled by the command palette instead).
 */
export function extractInlineModelQuery(input: string): string | null {
  const modelTrigger = input.match(/^\/model(?:\s+(.*))$/i);
  if (!modelTrigger) return null;
  return parseModelCommand(modelTrigger[1] ?? "").reference;
}

export type AutocompleteResolution =
  | { kind: "sticky" }
  | { kind: "session-list"; command: "resume" | "sessions" }
  | { kind: "model-picker"; query: string }
  | { kind: "command"; candidates: CommandDef[] }
  | { kind: "model"; query: string }
  | { kind: "file"; trigger: FileAcTrigger }
  | { kind: "none" };

/**
 * Decide which autocomplete overlay the current input should drive.
 * Sticky overlays (model-setup / profile-*) own the field and ignore triggers.
 */
export function resolveAutocompleteInput(
  input: string,
  acMode: AcMode,
  commands: readonly CommandDef[] = SLASH_COMMANDS,
): AutocompleteResolution {
  if (acMode === "model-picker") {
    return { kind: "model-picker", query: modelSearchQuery(input) };
  }
  if (isStickyAcMode(acMode)) return { kind: "sticky" };

  const sessionCommand = sessionListCommand(input);
  if (sessionCommand) return { kind: "session-list", command: sessionCommand };

  if (isCommandPaletteInput(input)) {
    return { kind: "command", candidates: matchSlashCommands(input, commands) };
  }

  const modelQuery = extractInlineModelQuery(input);
  if (modelQuery !== null) {
    return { kind: "model", query: modelQuery };
  }

  const trigger = extractFileAcTrigger(input);
  if (trigger) return { kind: "file", trigger };

  return { kind: "none" };
}

export type AutocompleteNavKey = {
  upArrow?: boolean;
  downArrow?: boolean;
  tab?: boolean;
  shift?: boolean;
  rightArrow?: boolean;
  leftArrow?: boolean;
  escape?: boolean;
  ctrl?: boolean;
  /** The raw character delivered with the keypress (for ctrl+letter chords). */
  ch?: string;
};

export type AutocompleteNavAction =
  | { type: "none" }
  | { type: "ignore" }
  | { type: "move"; index: number }
  | { type: "accept-command" }
  | { type: "accept-file" }
  | { type: "accept-model" }
  | { type: "toggle-model-section"; section: ModelPickerSection }
  | { type: "accept-session" }
  | { type: "cancel"; clearInput?: boolean }
  | { type: "delete-configured-model" };

/**
 * Pure keyboard mapping for autocomplete overlays.
 * `ignore` means the overlay owns the key (do not fall through to App shortcuts).
 */
export function resolveAutocompleteNav(
  acMode: AcMode,
  key: AutocompleteNavKey,
  acIndex: number,
  lengths: {
    commands: number;
    files: number;
    models: number;
    profiles: number;
    configuredModels?: number;
    modelPickerSection?: ModelPickerSection;
    sessions?: number;
    tasks?: number;
  },
): AutocompleteNavAction {
  if (acMode === "profile-name" || acMode === "model-setup" || acMode === "custom-model-setup") {
    if (key.escape) return { type: "cancel", clearInput: true };
    return { type: "ignore" };
  }

  if (acMode === "profile-list") {
    if (key.upArrow) return { type: "move", index: nextWrappedIndex(acIndex, -1, lengths.profiles) };
    if (key.downArrow) return { type: "move", index: nextWrappedIndex(acIndex, 1, lengths.profiles) };
    if (key.escape) return { type: "cancel", clearInput: true };
    return { type: "ignore" };
  }

  if (acMode === "command") {
    if (key.upArrow) return { type: "move", index: nextWrappedIndex(acIndex, -1, lengths.commands) };
    if (key.downArrow) return { type: "move", index: nextWrappedIndex(acIndex, 1, lengths.commands) };
    if (key.tab && !key.shift) return { type: "accept-command" };
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  if (acMode === "file") {
    if (key.upArrow) return { type: "move", index: nextClampedIndex(acIndex, -1, lengths.files) };
    if (key.downArrow) return { type: "move", index: nextClampedIndex(acIndex, 1, lengths.files) };
    if ((key.tab || key.rightArrow) && !key.shift) return { type: "accept-file" };
    if (key.escape) return { type: "cancel" };
    return { type: "none" };
  }

  if (acMode === "model" || acMode === "model-picker") {
    if (acMode === "model-picker" && (key.leftArrow || key.rightArrow)) {
      return {
        type: "toggle-model-section",
        section: key.rightArrow ? "catalog" : "configured",
      };
    }
    // Ctrl+D removes the highlighted saved model from the configured section.
    // In terminals Ctrl+D is delivered as the EOT control character ("\u0004")
    // with key.ctrl set; kitty-protocol terminals may surface the literal "d".
    // It is a no-op on the catalog side (there is nothing saved to delete).
    if (
      key.ctrl &&
      (key.ch === "\u0004" || key.ch === "d" || key.ch === "D") &&
      acMode === "model-picker" &&
      lengths.modelPickerSection === "configured"
    ) {
      return { type: "delete-configured-model" };
    }
    if (key.upArrow) return { type: "move", index: nextWrappedIndex(acIndex, -1, lengths.models) };
    if (key.downArrow) return { type: "move", index: nextWrappedIndex(acIndex, 1, lengths.models) };
    if (key.tab && !key.shift) {
      if (acMode === "model-picker" && lengths.modelPickerSection === "configured") return { type: "ignore" };
      return { type: "accept-model" };
    }
    if (key.escape) return { type: "cancel", clearInput: true };
    return { type: "none" };
  }

  if (acMode === "resume-messages") {
    if (key.upArrow) return { type: "move", index: nextClampedIndex(acIndex, -1, lengths.sessions ?? 0) };
    if (key.downArrow) return { type: "move", index: nextClampedIndex(acIndex, 1, lengths.sessions ?? 0) };
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  if (acMode === "session-list") {
    if (key.upArrow) return { type: "move", index: nextWrappedIndex(acIndex, -1, lengths.sessions ?? 0) };
    if (key.downArrow) return { type: "move", index: nextWrappedIndex(acIndex, 1, lengths.sessions ?? 0) };
    if (key.tab && !key.shift) return { type: "accept-session" };
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  if (acMode === "background-task-list") {
    if (key.upArrow) return { type: "move", index: nextClampedIndex(acIndex, -1, lengths.tasks ?? 0) };
    if (key.downArrow) return { type: "move", index: nextClampedIndex(acIndex, 1, lengths.tasks ?? 0) };
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  if (acMode === "workspace-diff-files") {
    if (key.upArrow) return { type: "move", index: nextClampedIndex(acIndex, -1, lengths.files) };
    if (key.downArrow) return { type: "move", index: nextClampedIndex(acIndex, 1, lengths.files) };
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  if (acMode === "background-task-actions") {
    if (key.escape) return { type: "cancel" };
    return { type: "ignore" };
  }

  return { type: "none" };
}
