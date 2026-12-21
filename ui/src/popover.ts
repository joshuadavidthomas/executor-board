import { useId } from "react";

/**
 * A button and the `popover` it opens, tied by CSS anchor positioning: the
 * browser puts the panel in the top layer under the button (flipping above
 * near the bottom of the screen) and closes it on Escape or a click outside.
 * Spread `trigger` on the button and `panel` on the popover.
 */
export function useAnchored() {
  const id = useId();
  const anchor = `--anchor-${id.replace(/[^\w-]/g, "")}`;
  return {
    id,
    trigger: { popoverTarget: id, style: { anchorName: anchor } },
    panel: { id, popover: "auto" as const, style: { positionAnchor: anchor } },
  };
}

/** Where an anchored panel sits: under its button, its right edge on the button's, above it if there's no room below. */
export const ANCHORED = "inset-auto m-0 mt-1 [position-area:block-end_span-inline-start] [position-try-fallbacks:flip-block]";
