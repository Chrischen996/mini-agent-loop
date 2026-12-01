// Prompt input area: owns the *live* prompt text.
//
// The owning session view (`AgentSessionApp`) deliberately does NOT subscribe
// to the raw input string at its top level — doing so re-renders the whole
// tree on every keystroke. Instead it passes the external `InputStore` down
// here and this component (a leaf) subscribes via `useSyncExternalStore`, so
// a plain character only re-renders this small subtree. The parent computes
// the prompt's row count from a derived int snapshot, which changes only when
// the physical row count actually changes (newline / wrap).

import React, { useSyncExternalStore } from "react";
import { PromptInput, type PromptInputProps } from "./PromptInput.tsx";
import type { InputStore } from "../input-store.ts";

type PromptAreaProps = Omit<PromptInputProps, "value"> & {
  /** External prompt store; the live text is read from here. */
  inputStore: InputStore;
  /** Bumps to remount the text input and reset the cursor (see PromptInput key). */
  inputEpoch: number;
};

export function PromptArea({ inputStore, inputEpoch, ...promptInputProps }: PromptAreaProps): React.ReactElement {
  // Subscribe locally: only this subtree (and the picker overlay above) sees a
  // fresh `value` per keystroke. The parent stays stable on plain typing.
  const value = useSyncExternalStore(inputStore.subscribe, inputStore.get, inputStore.get);

  return <PromptInput key={inputEpoch} value={value} {...promptInputProps} />;
}
