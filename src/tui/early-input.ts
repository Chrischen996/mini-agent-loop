/**
 * Seed the keystrokes typed during the startup window into the prompt.
 *
 * The early stdin capture (`early-stdin.ts`) buffers everything typed before
 * the first frame. Instead of replaying that buffer through Ink's live key
 * parser in one burst — which is how the early characters "materialise all at
 * once" on a fresh launch — clean typed text is stashed here and seeded into
 * the input box's initial value on first mount: the text is simply there,
 * cursor at the end, with no keypress flashing and no duplication.
 *
 * Only clean typed text is seedable. Anything carrying an ESC byte (arrow
 * keys, Ctrl/Meta chords, mouse reports) must still be *interpreted* by the
 * key parser, so `cleanEarlySeed` declines it and the caller keeps the
 * legacy burst-replay path. That keeps the routing lossless: plain text is
 * seeded, key sequences always go to the parser.
 *
 * The early text belongs to the primary agent. `stashEarlyInput` runs once in
 * the TUI entry with the capture's buffer; `consumeEarlyInput` is called by
 * the first agent's mount, which seeds the input store and clears the stash
 * so any later-created agent sees an empty box.
 */
import { sanitizeInput } from "./input-utils.ts";

let earlyText: string | undefined;

/**
 * Return the prompt seed text for `raw` (the buffered early keystrokes), or
 * `""` when `raw` is empty or carries ESC sequences that must be replayed
 * through the key parser instead.
 *
 * Control bytes are stripped but newlines, tabs, and Unicode are kept; a
 * trailing submit newline is dropped so the text sits in the box without
 * auto-sending.
 */
export function cleanEarlySeed(raw: string): string {
  if (!raw) return "";
  // An ESC byte means arrow keys, Ctrl chords, or mouse reports are mixed in
  // — not plain typed text. Those must reach the key parser; decline to seed.
  if (raw.includes("\x1b")) return "";
  const seeded = sanitizeInput(raw).replace(/\n+$/, "");
  return seeded;
}

/**
 * Buffer seedable early keystrokes. Returns `true` when the text was stashed
 * (the caller must NOT also burst-replay it), `false` when the leftover is
 * empty or carries sequences for the key parser (replay it as before).
 */
export function stashEarlyInput(raw: string): boolean {
  const seeded = cleanEarlySeed(raw);
  if (!seeded) return false;
  earlyText = seeded;
  return true;
}

/**
 * Consume the stashed early keystrokes exactly once. Returns the seed text
 * (or `""` when nothing was stashed or it was already consumed), and clears
 * the stash so later agents start with an empty box.
 */
export function consumeEarlyInput(): string {
  const text = earlyText ?? "";
  earlyText = undefined;
  return text;
}
