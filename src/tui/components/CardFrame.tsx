import React from "react";
import { Box } from "ink";
import { panelBorderStyle } from "../pixel-glyphs.ts";

/**
 * Frame chrome shared by the confirmation cards that render between the feed
 * and the input row (permission, mode request, ask_user question, plan
 * approval, todo run plan).
 *
 * Every card must occupy a deterministic row count so `useSessionLayout` can
 * reserve it before the card appears — an unreserved card overflows the frame
 * and Ink clears the whole screen. The frame itself (border style, padding,
 * width clamping, overflow) is identical across cards, so it lives here once;
 * each card passes only its accent color and content rows.
 *
 * Content children must be exactly as many rows as the card's budget function
 * (paired with `assertCardBudget` on the headless row-model side) — the
 * per-card tests assert the two paths agree.
 */
export type CardFrameProps = {
  /** Accent color for the border (also used by the card's title text). */
  borderColor: string;
  width?: number;
  children: React.ReactNode;
};

export function CardFrame({ borderColor, width, children }: CardFrameProps): React.ReactElement {
  return (
    <Box flexDirection="column" borderStyle={panelBorderStyle()} borderColor={borderColor} paddingX={1} width={width} minWidth={0} overflow="hidden">
      {children}
    </Box>
  );
}
