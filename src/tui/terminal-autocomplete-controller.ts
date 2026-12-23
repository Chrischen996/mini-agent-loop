import { ARGUMENT_COMMANDS, PATH_COMMANDS, SLASH_COMMANDS, type CommandDef } from "./slash-commands.ts";
import { listCandidates } from "./file-completion.ts";
import { modelChoices } from "./model-command.ts";
import type { ModelRef } from "../models.ts";
import type { PersistedSessionMeta } from "../session-store.ts";
import type { CustomModelSetupState, ModelSetupState, PendingProfileSetup, ProfileListState, RoleSetupState, ProfileSummary } from "./types.ts";
import {
  filterConfiguredModelProfiles,
  loadConfiguredModelProfiles,
  type ModelPickerSection,
} from "./model-picker.ts";
import type { ResumeMessageCandidate } from "./session-serialization.ts";
import { MODEL_PROTOCOL_CHOICES } from "./model-protocol-choices.ts";
import { type AcMode, type FileAcTrigger } from "./input-utils.ts";
import {
  currentAutocompleteNavIndex,
  sessionListCommand,
  resolveAutocompleteInput,
  resolveAutocompleteNav,
  type AutocompleteNavKey,
} from "./autocomplete.ts";

export type TerminalAutocompleteState = {
  mode: AcMode;
  index: number;
  commands: CommandDef[];
  files: string[];
  models: string[];
  configuredModels: ProfileSummary[];
  modelPickerSection: ModelPickerSection;
  sessions: PersistedSessionMeta[];
  resumeMessages?: ResumeMessageCandidate[];
  modelContextWindows: Record<string, number>;
  modelQuery: string;
  fileFragment: string;
  modelSetup?: ModelSetupState;
  customModelSetup?: CustomModelSetupState;
  pendingProfileSetup?: PendingProfileSetup;
  profileListState?: ProfileListState;
  roleSetup?: RoleSetupState;
  /** Candidate arguments for commands such as /tasks, /todo, /copy, and /resume. */
  argumentCandidates?: string[];
  argumentPrefix?: string;
  sessionCommand?: "resume" | "sessions";
  sessionLoading: boolean;
};

export type TerminalAutocompleteOptions = {
  cwd: string;
  getInput: () => string;
  setInput: (value: string) => void;
  onChange?: (state: TerminalAutocompleteState) => void;
  commands?: readonly CommandDef[];
  listSessionIds?: () => Promise<string[]>;
  listSessions?: () => Promise<PersistedSessionMeta[]>;
  /**
   * Delete a highlighted saved profile from the model picker's Configured
   * models section (Ctrl+D). Resolve `true` to refresh the list in place.
   */
  onModelPickerDeleteConfigured?: (name: string) => Promise<boolean>;
};

const EMPTY_STATE: TerminalAutocompleteState = {
  mode: null,
  index: 0,
  commands: [],
  files: [],
  models: [],
  configuredModels: [],
  modelPickerSection: "catalog",
  sessions: [],
  resumeMessages: [],
  modelContextWindows: {},
  modelQuery: "",
  fileFragment: "",
  modelSetup: undefined,
  customModelSetup: undefined,
  pendingProfileSetup: undefined,
  profileListState: undefined,
  roleSetup: undefined,
  argumentCandidates: undefined,
  argumentPrefix: undefined,
  sessionCommand: undefined,
  sessionLoading: false,
};

/** Headless autocomplete controller; the Ink UI uses useAutocomplete. */
export class TerminalAutocompleteController {
  private state: TerminalAutocompleteState = { ...EMPTY_STATE };
  private fileTrigger: FileAcTrigger | null = null;
  private requestId = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly options: TerminalAutocompleteOptions;
  private configuredModels: ProfileSummary[] = [];
  private modelPickerLoadId = 0;
  private modelPickerSectionPinned = false;

  constructor(options: TerminalAutocompleteOptions) {
    this.options = options;
  }

  getState(): TerminalAutocompleteState {
    return this.state;
  }

  update(input = this.options.getInput()): void {
    if (this.timer) clearTimeout(this.timer);
    const updateId = ++this.requestId;
    // Typing a fresh prompt while the rewind picker is open means the user is
    // abandoning it: clear the overlay so the typed text keeps working instead
    // of being swallowed by a rewind on the next Enter. The picker stays open
    // while the input is empty (the "choose history point" rows are driven by
    // arrow keys, not typing).
    if (this.state.mode === "resume-messages") {
      if (input.trim()) this.clear();
      return;
    }
    const argument = resolveArgumentInput(input);
    if (argument) {
      this.fileTrigger = null;
      const staticCandidates = argumentCandidates(argument.command);
      const pseudoCommand: CommandDef = {
        name: argument.command,
        usage: `${argument.prefix}<arg>`,
        description: "",
      };
      if (argument.command === "resume" && this.options.listSessionIds) {
        this.setState({
          ...EMPTY_STATE,
          mode: null,
          commands: [pseudoCommand],
          argumentPrefix: argument.prefix,
        });
        this.timer = setTimeout(async () => {
          const sessions = await this.options.listSessionIds!().catch(() => []);
          if (updateId !== this.requestId) return;
          const candidates = filterArguments(sessions, argument.query);
          this.setState({
            ...this.state,
            mode: candidates.length ? "command" : null,
            argumentCandidates: candidates,
            index: 0,
          });
        }, 0);
        return;
      }
      const candidates = filterArguments(staticCandidates, argument.query);
      this.setState({
        ...EMPTY_STATE,
        mode: candidates.length ? "command" : null,
        commands: candidates.length ? [pseudoCommand] : [],
        argumentCandidates: candidates,
        argumentPrefix: argument.prefix,
      });
      return;
    }
    const sessionCommand = sessionListCommand(input);
    if (sessionCommand && (this.options.listSessions || this.options.listSessionIds)) {
      this.fileTrigger = null;
      this.setState({
        ...EMPTY_STATE,
        mode: "session-list",
        sessionCommand,
        sessionLoading: true,
      });
      this.timer = setTimeout(async () => {
        const sessions = this.options.listSessions
          ? await this.options.listSessions().catch(() => [])
          : (await this.options.listSessionIds!().catch(() => [])).map((id) => ({
            id,
            createdAt: 0,
            lastActiveAt: 0,
            messageCount: 0,
            preview: "",
          }));
        if (updateId !== this.requestId) return;
        this.setState({
          ...this.state,
          mode: "session-list",
          sessions,
          sessionLoading: false,
          index: 0,
        });
      }, 0);
      return;
    }
    const resolution = resolveAutocompleteInput(input, this.state.mode, this.options.commands ?? SLASH_COMMANDS);
    if (resolution.kind === "sticky") return;
    if (resolution.kind === "model-picker") {
      const choices = modelChoices(resolution.query);
      const configuredModels = filterConfiguredModelProfiles(this.configuredModels, resolution.query);
      // Default to the catalog ("All models") section so Enter on a fresh
      // picker always re-enters the credential form; saved profiles activate
      // only after an explicit left-arrow switch to the configured section.
      const modelPickerSection: ModelPickerSection = this.modelPickerSectionPinned
        ? this.state.modelPickerSection
        : "catalog";
      const activeCount = modelPickerSection === "configured" ? configuredModels.length : choices.references.length;
      this.setState({ ...EMPTY_STATE, mode: "model-picker", modelQuery: resolution.query, models: choices.references, configuredModels, modelPickerSection, modelContextWindows: choices.contextWindows, index: Math.min(this.state.index, Math.max(0, activeCount - 1)) });
      return;
    }
    if (resolution.kind === "command") {
      this.fileTrigger = null;
      this.setState({ ...EMPTY_STATE, mode: resolution.candidates.length ? "command" : null, commands: resolution.candidates });
      return;
    }
    if (resolution.kind === "model") {
      const choices = modelChoices(resolution.query);
      this.fileTrigger = null;
      this.setState({ ...EMPTY_STATE, mode: "model", modelQuery: resolution.query, models: choices.references, modelContextWindows: choices.contextWindows });
      return;
    }
    if (resolution.kind === "file") {
      this.fileTrigger = resolution.trigger;
      this.setState({ ...EMPTY_STATE, mode: null, fileFragment: resolution.trigger.fragment });
      this.timer = setTimeout(async () => {
        const files = await listCandidates(this.options.cwd, resolution.trigger.fragment);
        if (updateId !== this.requestId) return;
        this.setState({ ...this.state, mode: files.length ? "file" : null, files, index: 0 });
      }, 150);
      return;
    }
    this.fileTrigger = null;
    this.setState({ ...EMPTY_STATE });
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.requestId += 1;
    this.fileTrigger = null;
    this.modelPickerLoadId += 1;
    this.configuredModels = [];
    this.modelPickerSectionPinned = false;
    this.setState({ ...EMPTY_STATE });
  }

  openResumeMessages(messages: ResumeMessageCandidate[]): void {
    this.setState({ ...EMPTY_STATE, mode: "resume-messages", resumeMessages: [...messages] });
  }

  openModelPicker(query = "", models?: ModelRef[], section?: ModelPickerSection): void {
    const choices = modelChoices(query, models);
    const requestId = ++this.modelPickerLoadId;
    // Match the hook: an explicit section (e.g. reopening right after the
    // add-custom-model save path) pins the picker there; a bare open keeps the
    // catalog default.
    this.modelPickerSectionPinned = section !== undefined;
    // Match Ink's openModelPicker: keep a bare query so empty input displays
    // the `Search models` placeholder rather than `/model `.
    this.options.setInput(query);
    this.setState({ ...EMPTY_STATE, mode: "model-picker", modelQuery: query, models: choices.references, modelContextWindows: choices.contextWindows, modelPickerSection: section ?? "catalog" });
    void loadConfiguredModelProfiles().then((profiles) => {
      if (requestId !== this.modelPickerLoadId || this.state.mode !== "model-picker") return;
      this.configuredModels = profiles;
      const configuredModels = filterConfiguredModelProfiles(profiles, this.state.modelQuery);
      this.setState({
        ...this.state,
        configuredModels,
        // Keep the requested section (matching the sync branch above): a bare
        // open lands on the catalog; an explicit section stays pinned.
        modelPickerSection: this.modelPickerSectionPinned
          ? this.state.modelPickerSection
          : "catalog",
        index: 0,
      });
    });
  }

  /**
   * Reload the Configured models list in place after a profile mutation
   * (deletion, or the add-custom-model save path reopens the picker).
   */
  refreshConfiguredModels(): void {
    if (this.state.mode !== "model-picker") return;
    const requestId = ++this.modelPickerLoadId;
    void loadConfiguredModelProfiles().then((profiles) => {
      if (requestId !== this.modelPickerLoadId || this.state.mode !== "model-picker") return;
      this.configuredModels = profiles;
      const configuredModels = filterConfiguredModelProfiles(profiles, this.state.modelQuery);
      this.setState({
        ...this.state,
        configuredModels,
        index: Math.min(this.state.index, Math.max(0, configuredModels.length - 1)),
      });
    });
  }

  openModelSetup(setup: ModelSetupState): void {
    // Preserve the subagent-role wizard state if we entered model-setup from
    // it (the "new model" path); roleSetup.pendingNewModelRoleIndex tells
    // submitModelSetup which role to bind the freshly-saved profile to.
    const preservedRoleSetup = this.state.roleSetup ?? undefined;
    this.setState({
      ...EMPTY_STATE,
      mode: "model-setup",
      modelSetup: setup,
      ...(preservedRoleSetup !== undefined ? { roleSetup: preservedRoleSetup } : {}),
    });
  }

  setModelSetup(setup: ModelSetupState | undefined): void {
    if (!setup) {
      this.clear();
      return;
    }
    this.setState({ ...this.state, mode: "model-setup", modelSetup: setup });
  }

  openProfileName(setup: PendingProfileSetup): void {
    this.setState({ ...EMPTY_STATE, mode: "profile-name", pendingProfileSetup: setup });
  }

  openProfileList(profileListState: ProfileListState): void {
    this.setState({ ...EMPTY_STATE, mode: "profile-list", profileListState });
  }

  openRoleSetup(roleSetup: RoleSetupState): void {
    this.setState({ ...EMPTY_STATE, mode: "role-setup", roleSetup });
  }

  setRoleSetup(roleSetup: RoleSetupState | undefined): void {
    if (!roleSetup) {
      this.clear();
      return;
    }
    this.setState({ ...this.state, mode: "role-setup", roleSetup });
  }

  handleKey(key: AutocompleteNavKey): boolean {
    const state = this.state;

    if (state.mode === "model-setup" && state.modelSetup?.field === "protocol" && (key.upArrow || key.downArrow)) {
      const current = state.modelSetup.protocolIndex ?? 0;
      const next = Math.min(Math.max(current + (key.upArrow ? -1 : 1), 0), MODEL_PROTOCOL_CHOICES.length - 1);
      if (next !== current) this.setState({ ...state, modelSetup: { ...state.modelSetup, protocolIndex: next } });
      return true;
    }

    // Role-setup wizard has its own 2D navigation (role × profile + "new model").
    if (state.mode === "role-setup" && state.roleSetup) {
      const rs = state.roleSetup;
      // totalOptions = inherit(1) + saved profiles(n) + new model(1)
      const totalOptions = rs.profileNames.length + 2;
      if (key.upArrow) {
        this.setState({ ...state, roleSetup: { ...rs, currentRoleIndex: Math.max(0, rs.currentRoleIndex - 1) } });
        return true;
      }
      if (key.downArrow) {
        this.setState({ ...state, roleSetup: { ...rs, currentRoleIndex: Math.min(rs.roles.length - 1, rs.currentRoleIndex + 1) } });
        return true;
      }
      if (key.leftArrow || (key.tab && key.shift)) {
        this.setState({ ...state, roleSetup: { ...rs, selectedIndex: Math.max(0, rs.selectedIndex - 1) } });
        return true;
      }
      if (key.rightArrow || key.tab) {
        this.setState({ ...state, roleSetup: { ...rs, selectedIndex: (rs.selectedIndex + 1) % totalOptions } });
        return true;
      }
      if (key.escape) {
        this.clear();
        return true;
      }
      return true;
    }

    const navIndex = currentAutocompleteNavIndex(state.mode, state.index, state.profileListState?.selectedIndex ?? 0);
    const action = resolveAutocompleteNav(state.mode, key, navIndex, {
      commands: state.argumentCandidates?.length ?? state.commands.length,
      files: state.files.length,
      models: state.mode === "model-picker" && state.modelPickerSection === "configured"
        ? state.configuredModels.length
        : state.models.length,
      configuredModels: this.configuredModels.length,
      modelPickerSection: state.modelPickerSection,
      profiles: state.profileListState?.profiles.length ?? 0,
      sessions: state.mode === "resume-messages" ? (state.resumeMessages?.length ?? 0) : state.sessions.length,
    });
    switch (action.type) {
      case "none": return false;
      case "ignore": return true;
      case "move":
        if (state.mode === "profile-list" && state.profileListState) {
          this.setState({ ...state, profileListState: { ...state.profileListState, selectedIndex: action.index } });
        } else {
          this.setState({ ...state, index: action.index });
        }
        return true;
      case "accept-command": {
        if (state.argumentCandidates && state.argumentPrefix) {
          const chosen = state.argumentCandidates[state.index];
          if (chosen) this.options.setInput(`${state.argumentPrefix}${chosen}`);
          this.clear();
          return true;
        }
        const command = state.commands[state.index];
        if (!command) return true;
        this.options.setInput(PATH_COMMANDS.has(command.name) || ARGUMENT_COMMANDS.has(command.name) ? `/${command.name} ` : `/${command.name}`);
        this.clear();
        return true;
      }
      case "accept-file": {
        const trigger = this.fileTrigger;
        const chosen = state.files[state.index];
        if (trigger && chosen) this.options.setInput(trigger.replaceFn(chosen));
        this.clear();
        return true;
      }
      case "accept-model": {
        if (state.mode === "model-picker" && state.modelPickerSection === "configured") {
          const profile = state.configuredModels[state.index];
          if (profile) this.options.setInput(`/model ${profile.model}`);
          this.clear();
          return true;
        }
        const chosen = state.models[state.index];
        if (chosen) this.options.setInput(`/model ${chosen}`);
        this.clear();
        return true;
      }
      case "toggle-model-section":
        this.modelPickerSectionPinned = true;
        this.setState({ ...state, modelPickerSection: action.section, index: 0 });
        return true;
      case "accept-session": {
        const session = state.sessions[state.index];
        if (session) this.options.setInput(`/resume ${session.id}`);
        this.clear();
        return true;
      }
      case "delete-configured-model": {
        const profile = state.configuredModels[state.index];
        if (!profile) return true;
        void this.options.onModelPickerDeleteConfigured?.(profile.name).then((succeeded) => {
          if (succeeded) this.refreshConfiguredModels();
        });
        return true;
      }
      case "cancel":
        if (action.clearInput) this.options.setInput("");
        this.clear();
        return true;
    }
  }

  /** Start file completion when Tab is pressed before the debounced scan ran. */
  handleTab(): boolean {
    if (this.state.mode) return this.handleKey({ tab: true });
    if (this.state.argumentPrefix) return true;
    const resolution = resolveAutocompleteInput(this.options.getInput(), null, this.options.commands ?? SLASH_COMMANDS);
    if (resolution.kind !== "file") return false;
    this.update(this.options.getInput());
    return true;
  }

  private setState(next: TerminalAutocompleteState): void {
    this.state = next;
    this.options.onChange?.(next);
  }
}

const STATIC_ARGUMENTS: Record<string, readonly string[]> = {
  copy: ["last", "assistant", "input", "tool", "thinking", "user", "all"],
  tasks: ["show", "hide", "compact", "expanded", "clear"],
  todo: ["list", "add", "start", "pending", "done", "edit", "delete", "clear"],
  skill: ["list", "status", "ls", "on", "off", "clear", "only", "set"],
  skills: ["list", "status", "ls", "on", "off", "clear", "only", "set"],
  resume: [],
};

function resolveArgumentInput(input: string): { command: string; query: string; prefix: string } | undefined {
  const match = input.match(/^\/(copy|tasks|todo|skill|skills|resume)\s+([^\s]*)$/i);
  if (!match) return undefined;
  const command = match[1]!.toLowerCase();
  return { command, query: match[2] ?? "", prefix: `/${command} ` };
}

function argumentCandidates(command: string): readonly string[] {
  return STATIC_ARGUMENTS[command] ?? [];
}

function filterArguments(values: readonly string[], query: string): string[] {
  const needle = query.toLowerCase();
  return [...new Set(values)].filter((value) => value.toLowerCase().startsWith(needle));
}
