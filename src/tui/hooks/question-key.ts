import { resolveAskUserKey } from "../../communication/ask-user.ts";
import type { QuestionDecision } from "./usePendingQuestion.ts";

/** Native key shape — no Ink dependency so the mapping stays testable. */
type Key = {
  escape?: boolean;
  return?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  ctrl?: boolean;
  shift?: boolean;
};

export type QuestionKeyOutcome =
  /** Route this decision to `resolveQuestion`. */
  | { kind: "decision"; decision: QuestionDecision }
  /** Swallow the key: the option list owns the keyboard, nothing else runs. */
  | { kind: "swallow" }
  /** Not ours: typing/Enter/paste reach the prompt area unchanged. */
  | { kind: "pass" };

/**
 * Map one key press while the model's `ask_user` question is pending.
 *
 * Mirrors `resolveModeRequestDecision`: a pure function over the native key
 * shape so the mapping stays testable without Ink. The distinction between
 * `swallow` and `pass` matters:
 *
 * - A question **with options** owns the keyboard. Any unmapped key is
 *   swallowed so a stray character cannot leak into the prompt input.
 * - A **free-form** question only owns Esc; typing and Enter must reach the
 *   normal prompt path so the user can write an answer.
 */
export function resolveQuestionKey(
  ch: string,
  key: Key,
  pending: { options?: string[]; workflow?: "specdev-clarification" } | undefined,
): QuestionKeyOutcome {
  if (!pending) return { kind: "pass" };
  const options = pending.options ?? [];

  if (options.length === 0) {
    return key.escape
      ? { kind: "decision", decision: { kind: "dismiss" } }
      : { kind: "pass" };
  }

  // Option cards own the keyboard, so M can safely be a SpecDev shortcut
  // there. Free-form answers must pass every text character through.
  if ((ch === "m" || ch === "M") && pending.workflow === "specdev-clarification") {
    return { kind: "decision", decision: { kind: "change-coder-model" } };
  }

  if (key.escape) return { kind: "decision", decision: { kind: "dismiss" } };
  if (key.upArrow) return { kind: "decision", decision: { kind: "move", delta: -1 } };
  if (key.downArrow) return { kind: "decision", decision: { kind: "move", delta: 1 } };

  const decision = resolveAskUserKey(ch, key, options.length);
  switch (decision.kind) {
    case "submit":
      return { kind: "decision", decision: { kind: "answer" } };
    case "digit":
      return { kind: "decision", decision: { kind: "answer", index: decision.index } };
    case "other":
      return { kind: "decision", decision: { kind: "other" } };
    default:
      // "none" / "dismiss" (already handled above): swallow so the prompt
      // never sees a character while the option list has focus.
      return { kind: "swallow" };
  }
}
