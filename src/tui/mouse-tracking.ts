export const ENABLE_MOUSE_TRACKING = "\x1b[?1000h\x1b[?1006h";
export const DISABLE_MOUSE_TRACKING = "\x1b[?1006l\x1b[?1000l";

/**
 * Bracketed paste (`?2004`). Terminals wrap pasted text in
 * `ESC[200~ … ESC[201~`, so the stdin filter can keep the interior as one
 * read: a multi-line paste stays a draft instead of submitting per line.
 */
export const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
export const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
