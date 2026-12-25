import {
  ADD_CUSTOM_MODEL_ROW,
  PROVIDER_DELETE_CONFIRM_MS,
  customProviderForConfiguredProfile,
  customProviderProfilesCountSync,
  providerDeleteConfirmNotice,
} from "../model-picker.ts";
import { useState, useCallback, useRef, useEffect, useSyncExternalStore } from "react";
import { type CommandDef } from "../components/FileAutocomplete.tsx";
import { ARGUMENT_COMMANDS, PATH_COMMANDS } from "../slash-commands.ts";
import { listCandidates } from "../file-completion.ts";
import { modelChoices } from "../model-command.ts";
import type { TuiAction } from "../state.ts";
import { type AcMode, type FileAcTrigger } from "../input-utils.ts";
import type { ModelRef } from "../../models.ts";
import type { PersistedSessionMeta } from "../../session-store.ts";
import type { ResumeMessageCandidate } from "../session-serialization.ts";
import type { ModelSetupState, PendingProfileSetup, ProfileListState, ProfileSummary } from "../types.ts";
import {
  filterConfiguredModelProfiles,
  loadConfiguredModelProfiles,
  type ModelPickerSection,
} from "../model-picker.ts";
import {
  autocompleteTriggerKey,
  currentAutocompleteNavIndex,
  isOverlayAcMode,
  resolveAutocompleteInput,
  resolveAutocompleteNav,
  sessionListCommand,
  type AutocompleteNavKey,
} from "../autocomplete.ts";

type PendingProviderDelete = {
  provider: string;
  profileName: string;
  timer: ReturnType<typeof setTimeout>;
};

/** Module-level no-op subscriber so a missing store never re-subscribes. */
const STABLE_NO_SUBSCRIBE: (listener: () => void) => () => void = () => () => {};

export type UseAutocompleteOptions = {
  /**
   * External prompt-input store. When provided, the hook subscribes to a
   * stable trigger snapshot (see `autocompleteTriggerKey`) instead of the raw
   * input string, so a plain keystroke that does not change an active
   * autocomplete trigger does not re-render the owning component. When
   * omitted (tests / headless), the `input` prop below is used directly.
   */
  inputStore?: { subscribe(listener: () => void): () => void; get(): string };
  /** Raw input text; used when `inputStore` is not supplied. */
  input?: string;
  cwd: string;
  setInput: (value: string) => void;
  resetInputCursorToEnd: () => void;
  listSessions?: () => Promise<PersistedSessionMeta[]>;
  onResumeSession?: (sessionId: string) => void;
  /**
   * Delete a saved profile from the model picker's Configured models section
   * (Ctrl+D on a highlighted row). Returns `true` so the picker refreshes the
   * list in place, or `false` when deletion failed (the picker stays open so
   * the user sees the list unchanged).
   */
  onModelPickerDeleteConfigured?: (name: string) => Promise<boolean>;
  /**
   * Delete an entire custom provider and all of its generated profiles after
   * the user confirms with a second Ctrl+D within 5s. When omitted, deletion
   * falls back to `onModelPickerDeleteConfigured(fallbackProfileName)`.
   */
  onModelPickerDeleteCustomProvider?: (provider: string, fallbackProfileName: string) => Promise<boolean>;
  /**
   * Receives the `ADD_NOTICE` action emitted for the first Ctrl+D confirmation
   * prompt. Falls back to an optional `dispatch` prop when omitted.
   */
  dispatchNotice?: (action: Extract<TuiAction, { type: "ADD_NOTICE" }>) => void;
  /** Reducer dispatch used for confirmation notices when `dispatchNotice` is not given. */
  dispatch?: (action: TuiAction) => void;
};

export function useAutocomplete({
  inputStore,
  input,
  cwd,
  setInput,
  resetInputCursorToEnd,
  listSessions,
  onResumeSession,
  onModelPickerDeleteConfigured,
  onModelPickerDeleteCustomProvider,
  dispatchNotice,
  dispatch,
}: UseAutocompleteOptions) {
  const [acMode, setAcMode] = useState<AcMode>(null);
  const [acIndex, setAcIndex] = useState(0);
  const [cmdCandidates, setCmdCandidates] = useState<CommandDef[]>([]);
  const [fileCandidates, setFileCandidates] = useState<string[]>([]);
  const [modelCandidates, setModelCandidates] = useState<string[]>([]);
  const [configuredModelCandidates, setConfiguredModelCandidates] = useState<ProfileSummary[]>([]);
  const [modelPickerSection, setModelPickerSection] = useState<ModelPickerSection>("catalog");
  const [sessionCandidates, setSessionCandidates] = useState<PersistedSessionMeta[]>([]);
  const [sessionCommand, setSessionCommand] = useState<"resume" | "sessions" | undefined>();
  const [sessionLoading, setSessionLoading] = useState(false);
  const [resumeMessageCandidates, setResumeMessageCandidates] = useState<ResumeMessageCandidate[]>([]);
  const [modelContextWindows, setModelContextWindows] = useState<Record<string, number>>({});
  const [modelQuery, setModelQuery] = useState("");
  const [modelSetup, setModelSetup] = useState<ModelSetupState | undefined>();
  const [pendingProfileSetup, setPendingProfileSetup] = useState<PendingProfileSetup | null>(null);
  const [profileListState, setProfileListState] = useState<ProfileListState | null>(null);
  const [fileFragment, setFileFragment] = useState("");
  const fileTriggerRef = useRef<FileAcTrigger | null>(null);
  const acDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const acRequestRef = useRef(0);
  const sessionListRequestRef = useRef<"resume" | "sessions" | null>(null);
  const configuredModelsRef = useRef<ProfileSummary[]>([]);
  const modelPickerLoadRef = useRef(0);
  const modelQueryRef = useRef("");
  const modelPickerSectionPinnedRef = useRef(false);
  const explicitModelPickerOpenRef = useRef(false);
  const dismissedInputRef = useRef<string | null>(null);
  const dismissedTriggerRef = useRef<string | null>(null);
  const pendingProviderDeleteRef = useRef<PendingProviderDelete | null>(null);

  const clearPendingProviderDelete = useCallback(() => {
    const pending = pendingProviderDeleteRef.current;
    if (!pending) return;
    pendingProviderDeleteRef.current = null;
    clearTimeout(pending.timer);
  }, []);

  useEffect(() => clearPendingProviderDelete, [clearPendingProviderDelete]);

  // Invalidate an armed confirmation when the highlighted row or section moves.
  useEffect(() => {
    const pending = pendingProviderDeleteRef.current;
    if (!pending) return;
    const highlighted = configuredModelCandidates[acIndex];
    if (
      acMode !== "model-picker"
      || modelPickerSection !== "configured"
      || highlighted?.name !== pending.profileName
    ) {
      clearPendingProviderDelete();
    }
  }, [acMode, modelPickerSection, acIndex, configuredModelCandidates, clearPendingProviderDelete]);

  const emitNotice = useCallback(
    (action: Extract<TuiAction, { type: "ADD_NOTICE" }>) => {
      if (dispatchNotice) dispatchNotice(action);
      else dispatch?.(action);
    },
    [dispatchNotice, dispatch],
  );

  // ── stable trigger snapshot (decouples the hook from per-keystroke re-render) ──
  // When `inputStore` is supplied, the owning (1900-line) session view renders
  // once and this hook re-runs ONLY when the autocomplete trigger key changes:
  // plain-text typing keeps the key constant, so a keystroke no longer re-renders
  // the parent. The key is recomputed when the store text OR `acMode` changes
  // (a programmatic picker open/close must re-run resolution even when the raw
  // input was untouched). `useSyncExternalStore` is safe here because the
  // snapshot is a primitive string (value-equal), never a fresh object. Without
  // a store (tests / headless) the raw `input` prop is used, preserving the
  // legacy per-keystroke behavior.
  const subscribeInput = useCallback((listener: () => void) => {
    if (!inputStore) return STABLE_NO_SUBSCRIBE(listener);
    return inputStore.subscribe(() => {
      const current = inputStore.get();
      if (dismissedInputRef.current !== null && current !== dismissedInputRef.current) {
        dismissedInputRef.current = null;
        dismissedTriggerRef.current = null;
      }
      listener();
    });
  }, [inputStore]);

  const effectiveInput = useSyncExternalStore(
    subscribeInput,
    () => (inputStore ? autocompleteTriggerKey(inputStore.get(), acMode) : (input ?? "")),
    () => (input ?? ""),
  );

  const clearAc = useCallback(() => {
    clearPendingProviderDelete();
    acRequestRef.current += 1;
    setAcMode(null);
    setCmdCandidates([]);
    setFileCandidates([]);
    setModelCandidates([]);
    setConfiguredModelCandidates([]);
    setModelPickerSection("catalog");
    setSessionCandidates([]);
    setSessionCommand(undefined);
    setSessionLoading(false);
    setResumeMessageCandidates([]);
    setModelContextWindows({});
    setModelQuery("");
    modelQueryRef.current = "";
    modelPickerLoadRef.current += 1;
    configuredModelsRef.current = [];
    modelPickerSectionPinnedRef.current = false;
    explicitModelPickerOpenRef.current = false;
    setModelSetup(undefined);
    setFileFragment("");
    fileTriggerRef.current = null;
    setAcIndex(0);
    setPendingProfileSetup(null);
    setProfileListState(null);
    sessionListRequestRef.current = null;
  }, [clearPendingProviderDelete]);

  useEffect(() => {
    if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
    const trigger = inputStore ? inputStore.get() : (input ?? "");
    if (dismissedInputRef.current !== null && dismissedInputRef.current !== trigger) {
      dismissedInputRef.current = null;
      dismissedTriggerRef.current = null;
    }
    if (dismissedInputRef.current === trigger && dismissedTriggerRef.current === effectiveInput && acMode === null) return;

    const requestedSessionCommand = sessionListCommand(effectiveInput);
    if (requestedSessionCommand && listSessions) {
      // Changing acMode to session-list causes this effect to run again. The
      // input has not changed, so reuse the in-flight request instead of
      // scanning the session directory a second time.
      if (sessionListRequestRef.current === requestedSessionCommand && acMode === "session-list") {
        return () => {
          if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
        };
      }
      const requestId = ++acRequestRef.current;
      sessionListRequestRef.current = requestedSessionCommand;
      setCmdCandidates([]);
      setFileCandidates([]);
      setModelCandidates([]);
      setModelContextWindows({});
      setModelQuery("");
      setFileFragment("");
      fileTriggerRef.current = null;
      setSessionCommand(requestedSessionCommand);
      setSessionCandidates([]);
      setSessionLoading(true);
      setAcMode("session-list");
      setAcIndex(0);
      void listSessions().then((sessions) => {
        if (requestId !== acRequestRef.current) return;
        setSessionCandidates(sessions);
        setSessionLoading(false);
      }).catch(() => {
        if (requestId !== acRequestRef.current) return;
        setSessionCandidates([]);
        setSessionLoading(false);
      });
      return () => {
        // React runs this cleanup before the next effect. Keep the request
        // alive while the same session command is still active; the next
        // effect invalidates it when the input leaves the picker or changes
        // to another session command. clearAc() can invalidate it earlier.
        if (sessionListRequestRef.current !== requestedSessionCommand) {
          acRequestRef.current += 1;
        }
        if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
      };
    }

    const requestId = ++acRequestRef.current;
    sessionListRequestRef.current = null;

    const resolution = resolveAutocompleteInput(effectiveInput, acMode);

    if (resolution.kind === "model-picker") {
      explicitModelPickerOpenRef.current = false;
      const choices = modelChoices(resolution.query);
      const configuredModels = filterConfiguredModelProfiles(configuredModelsRef.current, resolution.query);
      setModelQuery(resolution.query);
      modelQueryRef.current = resolution.query;
      setModelCandidates(choices.references);
      setConfiguredModelCandidates(configuredModels);
      setModelContextWindows(choices.contextWindows);
      // Default to the catalog ("All models") section so Enter on a fresh
      // picker always re-enters the credential form. Saved profiles are only
      // activated after explicitly switching to the configured section
      // (left arrow), keeping reuse an intentional action.
      const nextSection = modelPickerSectionPinnedRef.current
        ? modelPickerSection
        : "catalog";
      if (nextSection !== "configured") clearPendingProviderDelete();
      setModelPickerSection(nextSection);
      const activeCandidateCount = nextSection === "configured"
        ? configuredModels.length
        : choices.references.length;
      setAcIndex((index) => Math.min(index, Math.max(0, activeCandidateCount - 1)));
      return;
    }

    clearPendingProviderDelete();
    if (resolution.kind === "sticky") return;
    // Typing a fresh prompt while the rewind picker is open means the user is
    // abandoning it: clear the overlay so the typed text keeps working instead
    // of being swallowed by a rewind on the next Enter. The picker stays open
    // while the input is empty (the "choose history point" rows are driven by
    // arrow keys, not typing).
    if (acMode === "resume-messages") {
      if (effectiveInput.trim()) clearAc();
      return;
    }

    if (resolution.kind === "command") {
      acDebounceRef.current = setTimeout(() => {
        if (requestId !== acRequestRef.current) return;
        setCmdCandidates(resolution.candidates);
        setFileCandidates([]);
        setSessionCandidates([]);
        setSessionCommand(undefined);
        setSessionLoading(false);
        setAcMode(resolution.candidates.length > 0 ? "command" : null);
        setAcIndex(0);
      }, 80);
      return () => {
        if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
      };
    }

    if (resolution.kind === "model") {
      acDebounceRef.current = setTimeout(() => {
        if (requestId !== acRequestRef.current) return;
        const choices = modelChoices(resolution.query);
        setModelQuery(resolution.query);
        setModelCandidates(choices.references);
        setModelContextWindows(choices.contextWindows);
        setCmdCandidates([]);
        setFileCandidates([]);
        setSessionCandidates([]);
        setSessionCommand(undefined);
        setSessionLoading(false);
        setAcMode("model");
        setAcIndex(0);
      }, 80);
      return () => {
        if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
      };
    }

    if (resolution.kind === "file") {
      fileTriggerRef.current = resolution.trigger;
      setFileFragment(resolution.trigger.fragment);
      setCmdCandidates([]);
      setSessionCandidates([]);
      setSessionCommand(undefined);
      setSessionLoading(false);
      acDebounceRef.current = setTimeout(async () => {
        const candidates = await listCandidates(cwd, resolution.trigger.fragment);
        if (requestId !== acRequestRef.current) return;
        setFileCandidates(candidates);
        setAcMode(candidates.length > 0 ? "file" : null);
        setAcIndex(0);
      }, 300);
      return () => {
        if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
      };
    }

    // An external input-store update can commit a render with the previous
    // autocomplete mode before the mode update from openModelPicker lands.
    // Do not let that stale `none` effect clear the picker being opened.
    if (explicitModelPickerOpenRef.current) return;
    clearAc();

    return () => {
      acRequestRef.current += 1;
      if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
    };
  }, [effectiveInput, cwd, clearAc, acMode, listSessions, modelPickerSection, clearPendingProviderDelete]);

  const acceptCommand = useCallback(
    (idx: number) => {
      const cmd = cmdCandidates[idx];
      if (!cmd) return;
      if (PATH_COMMANDS.has(cmd.name) || ARGUMENT_COMMANDS.has(cmd.name)) {
        setInput(`/${cmd.name} `);
      } else {
        setInput(`/${cmd.name}`);
        clearAc();
      }
      resetInputCursorToEnd();
      setAcMode(null);
      setCmdCandidates([]);
      setAcIndex(0);
    },
    [cmdCandidates, clearAc, resetInputCursorToEnd, setInput],
  );

  const acceptFile = useCallback(
    (idx: number) => {
      const trigger = fileTriggerRef.current;
      const chosen = fileCandidates[idx];
      if (!trigger || !chosen) return;
      setInput(trigger.replaceFn(chosen));
      resetInputCursorToEnd();
      clearAc();
    },
    [fileCandidates, clearAc, resetInputCursorToEnd, setInput],
  );

  const acceptModel = useCallback(
    (idx: number) => {
      if (acMode === "model-picker" && modelPickerSection === "configured") {
        return false;
      }
      const chosen = modelCandidates[idx];
      if (!chosen || chosen === ADD_CUSTOM_MODEL_ROW) return false;
      setInput(`/model ${chosen}`);
      resetInputCursorToEnd();
      clearAc();
      return true;
    },
    [acMode, modelPickerSection, modelCandidates, clearAc, resetInputCursorToEnd, setInput],
  );

  const handleTabAt = useCallback(
    (inputVal: string) => {
      // App.useInput already owns Tab while a picker/overlay is open.
      if (isOverlayAcMode(acMode)) return;
      const resolution = resolveAutocompleteInput(inputVal, null);
      if (resolution.kind !== "file") return;
      fileTriggerRef.current = resolution.trigger;
      setFileFragment(resolution.trigger.fragment);
      setCmdCandidates([]);
      setAcMode("file");
      if (acDebounceRef.current) clearTimeout(acDebounceRef.current);
      acDebounceRef.current = setTimeout(async () => {
        const candidates = await listCandidates(cwd, resolution.trigger.fragment);
        setFileCandidates(candidates);
      }, 0);
    },
    [acMode, cwd],
  );

  const openResumeMessages = useCallback((candidates: ResumeMessageCandidate[]) => {
    setResumeMessageCandidates([...candidates]);
    setAcIndex(0);
    setInput("");
    setAcMode("resume-messages");
  }, [setInput]);

  const openModelPicker = useCallback(
    (query = "", models?: ModelRef[], section?: ModelPickerSection) => {
      clearPendingProviderDelete();
      const choices = modelChoices(query, models);
      setModelQuery(query);
      modelQueryRef.current = query;
      setModelCandidates(choices.references);
      setModelContextWindows(choices.contextWindows);
      setConfiguredModelCandidates([]);
      // An explicit section (e.g. reopening right after the add-custom-model
      // save path persists a new profile) pins the picker there; a bare open
      // keeps the catalog default.
      modelPickerSectionPinnedRef.current = section !== undefined;
      explicitModelPickerOpenRef.current = true;
      setModelPickerSection(section ?? "catalog");
      setAcIndex(0);
      setAcMode("model-picker");
      // The prompt lives in an external store. Switch the owning mode before
      // changing its value so its synchronous subscription cannot render an
      // empty input with the old `null` mode and clear the picker we are opening.
      setInput(query);
      const requestId = ++modelPickerLoadRef.current;
      void loadConfiguredModelProfiles().then((profiles) => {
        if (requestId !== modelPickerLoadRef.current) return;
        configuredModelsRef.current = profiles;
        const filtered = filterConfiguredModelProfiles(profiles, modelQueryRef.current);
        setConfiguredModelCandidates(filtered);
        // Keep the requested section (matching the sync branch above): a bare
        // open must land on the catalog so Enter re-enters the credential
        // form; saved profiles activate only after an explicit left-arrow
        // switch, unless an explicit section was requested (pinned above).
        if (!modelPickerSectionPinnedRef.current) setModelPickerSection("catalog");
        setAcIndex(0);
      });
    },
    [setInput, clearPendingProviderDelete],
  );

  /**
   * Reload the Configured models list in place (same picker section, same
   * index clamped to the new size) after a profile mutation (delete or the
   * add-custom-model save path). Exposed so callers such as the onSaved
   * refresh chain can update the visible list without a full reopen.
   */
  const refreshConfiguredModels = useCallback(async (): Promise<void> => {
    const requestId = ++modelPickerLoadRef.current;
    const profiles = await loadConfiguredModelProfiles();
    if (requestId !== modelPickerLoadRef.current) return;
    configuredModelsRef.current = profiles;
    const filtered = filterConfiguredModelProfiles(profiles, modelQueryRef.current);
    setConfiguredModelCandidates(filtered);
    setAcIndex((index) => Math.min(index, Math.max(0, filtered.length - 1)));
  }, []);

  /** Delete the highlighted configured profile (Ctrl+D) and refresh in place. */
  const deleteConfiguredModel = useCallback(async (): Promise<void> => {
    const profile = configuredModelCandidates[acIndex];
    if (!profile) return;
    const provider = customProviderForConfiguredProfile(profile);
    if (!provider) {
      clearPendingProviderDelete();
      if (!onModelPickerDeleteConfigured) return;
      const succeeded = await onModelPickerDeleteConfigured(profile.name).catch(() => false);
      if (succeeded) await refreshConfiguredModels();
      return;
    }

    const pending = pendingProviderDeleteRef.current;
    if (
      pending
      && pending.provider === provider
      && pending.profileName === profile.name
    ) {
      clearPendingProviderDelete();
      let succeeded: boolean;
      if (onModelPickerDeleteCustomProvider) {
        succeeded = await onModelPickerDeleteCustomProvider(provider, pending.profileName).catch(() => false);
      } else if (onModelPickerDeleteConfigured) {
        succeeded = await onModelPickerDeleteConfigured(pending.profileName).catch(() => false);
      } else {
        return;
      }
      if (succeeded) await refreshConfiguredModels();
      return;
    }

    clearPendingProviderDelete();
    const count = customProviderProfilesCountSync(provider, configuredModelsRef.current);
    const timer = setTimeout(() => {
      if (pendingProviderDeleteRef.current?.timer === timer) {
        pendingProviderDeleteRef.current = null;
      }
    }, PROVIDER_DELETE_CONFIRM_MS);
    pendingProviderDeleteRef.current = { provider, profileName: profile.name, timer };
    const notice = providerDeleteConfirmNotice(provider, count);
    emitNotice({ type: "ADD_NOTICE", title: notice.title, text: notice.text });
  }, [
    configuredModelCandidates,
    acIndex,
    onModelPickerDeleteConfigured,
    onModelPickerDeleteCustomProvider,
    refreshConfiguredModels,
    clearPendingProviderDelete,
    emitNotice,
  ]);

  const handleAutocompleteKey = useCallback(
    (key: AutocompleteNavKey): boolean => {
      const navIndex = currentAutocompleteNavIndex(
        acMode,
        acIndex,
        profileListState?.selectedIndex ?? 0,
      );
      const action = resolveAutocompleteNav(acMode, key, navIndex, {
        commands: cmdCandidates.length,
        files: fileCandidates.length,
        models: acMode === "model-picker" && modelPickerSection === "configured"
          ? configuredModelCandidates.length
          : modelCandidates.length,
        configuredModels: configuredModelsRef.current.length,
        modelPickerSection,
        profiles: profileListState?.profiles.length ?? 0,
        sessions: acMode === "resume-messages" ? resumeMessageCandidates.length : sessionCandidates.length,
      });

      switch (action.type) {
        case "none":
          return false;
        case "ignore":
          return true;
        case "move":
          if (acMode === "model-picker") clearPendingProviderDelete();
          if (acMode === "profile-list") {
            setProfileListState((state) =>
              state ? { ...state, selectedIndex: action.index } : state,
            );
          } else {
            setAcIndex(action.index);
          }
          return true;
        case "accept-command":
          acceptCommand(acIndex);
          return true;
        case "accept-file":
          acceptFile(acIndex);
          return true;
        case "accept-model":
          acceptModel(acIndex);
          return true;
        case "toggle-model-section":
          clearPendingProviderDelete();
          modelPickerSectionPinnedRef.current = true;
          setModelPickerSection(action.section);
          setAcIndex(0);
          return true;
        case "accept-session": {
          const selected = sessionCandidates[acIndex];
          if (selected) {
            if (onResumeSession) onResumeSession(selected.id);
            else setInput(`/resume ${selected.id}`);
          }
          clearAc();
          return true;
        }
        case "cancel":
          if (action.clearInput) setInput("");
          else {
            dismissedInputRef.current = inputStore ? inputStore.get() : (input ?? "");
            dismissedTriggerRef.current = effectiveInput;
          }
          clearAc();
          return true;
        case "delete-configured-model":
          void deleteConfiguredModel();
          return true;
      }
    },
    [
      acMode,
      effectiveInput,
      input,
      inputStore,
      acIndex,
      cmdCandidates.length,
      fileCandidates.length,
      modelCandidates.length,
      configuredModelCandidates.length,
      modelPickerSection,
      sessionCandidates,
      resumeMessageCandidates,
      profileListState,
      acceptCommand,
      acceptFile,
      acceptModel,
      clearAc,
      setInput,
      onResumeSession,
      deleteConfiguredModel,
      clearPendingProviderDelete,
    ],
  );

  return {
    acMode,
    setAcMode,
    acIndex,
    setAcIndex,
    cmdCandidates,
    fileCandidates,
    modelCandidates,
    configuredModelCandidates,
    modelPickerSection,
    sessionCandidates,
    resumeMessageCandidates,
    sessionCommand,
    sessionLoading,
    modelContextWindows,
    modelQuery,
    modelSetup,
    setModelSetup,
    pendingProfileSetup,
    setPendingProfileSetup,
    profileListState,
    setProfileListState,
    fileFragment,
    clearAc,
    acceptCommand,
    acceptFile,
    acceptModel,
    handleTabAt,
    handleAutocompleteKey,
    openResumeMessages,
    openModelPicker,
    refreshConfiguredModels,
  };
}
