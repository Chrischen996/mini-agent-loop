import { useCallback } from "react";
import type { Dispatch } from "react";
import type { TuiAction } from "../../state.ts";
import { formatCopyResultNotice, resolveCopyTarget, type CopyTarget } from "../../copy-text.ts";
import { writeClipboardText } from "../../clipboard.ts";

type CopySources = {
  messages: import("../../state.ts").TuiState["messages"];
  focusedIndex: number;
  streamingText: string;
  streamingReasoning: string;
  /** Live store read so a draft typed since the last render is still copied. */
  getInput: () => string;
};

/**
 * `/copy` support: resolve the copy target from the current transcript state,
 * write it to the system clipboard, and report the outcome as a notice.
 *
 * The caller passes accessors instead of values so the returned callback only
 * changes when the sources it reads change, keeping the keyboard handler's
 * dependency list stable.
 */
export function useCopyResolvedText(
  dispatch: Dispatch<TuiAction>,
  sources: CopySources,
): (target?: CopyTarget) => Promise<void> {
  const { messages, focusedIndex, streamingText, streamingReasoning, getInput } = sources;
  return useCallback(
    async (target: CopyTarget = "auto") => {
      const selection = resolveCopyTarget({
        messages,
        focusedIndex,
        streamingText,
        streamingReasoning,
        input: getInput(),
        target,
      });
      if (!selection) {
        dispatch({
          type: "ADD_NOTICE",
          title: "Clipboard",
          text: "There is no transcript to copy. Use /copy last, /copy tool, or focus a message first.",
        });
        return;
      }
      const result = await writeClipboardText(selection.text);
      dispatch({
        type: "ADD_NOTICE",
        title: result.ok ? "Copied to clipboard" : "Copy failed",
        text: result.ok
          ? formatCopyResultNotice(selection, result.method)
          : (result.error ?? "Unable to write to the system clipboard"),
      });
    },
    [dispatch, messages, focusedIndex, streamingText, streamingReasoning, getInput],
  );
}
