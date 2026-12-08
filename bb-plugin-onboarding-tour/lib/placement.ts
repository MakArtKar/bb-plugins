// Where the caption bubble goes relative to the spotlighted element.
import type { Rect } from "./targets";

export type Side = "top" | "bottom" | "left" | "right" | "center" | "dock-bottom" | "dock-top";

export interface BubblePlacement {
  x: number;
  y: number;
  side: Side;
  /** Arrow offset along the bubble edge that faces the target, or null. */
  arrow: number | null;
}

export interface PlacementInput {
  target: Rect | null;
  bubble: { width: number; height: number };
  viewport: { width: number; height: number };
  compact: boolean;
  /** Space between the target and the bubble. */
  gap?: number;
  /** Space kept free at the viewport edges. */
  margin?: number;
  /** A side to try first. */
  prefer?: "right";
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Wide screens: the first side that fits the bubble, in the order below,
 * above, right, left (beside first for tall targets); else centred. Compact
 * screens: docked to the bottom edge, or to the top edge when the target sits
 * in the lower part of the screen (the composer on a phone), so the bubble
 * never covers it.
 */
export function placeBubble(input: PlacementInput): BubblePlacement {
  const gap = input.gap ?? 14;
  const margin = input.margin ?? 12;
  const { width: vw, height: vh } = input.viewport;
  const { width: bw, height: bh } = input.bubble;
  const target = input.target;

  if (input.compact) {
    const x = Math.max(margin, (vw - bw) / 2);
    const lower = target !== null && target.y + target.height / 2 > vh * 0.45;
    if (lower) return { x, y: margin, side: "dock-top", arrow: null };
    return { x, y: Math.max(margin, vh - bh - margin), side: "dock-bottom", arrow: null };
  }

  if (target === null) {
    return { x: Math.max(margin, (vw - bw) / 2), y: Math.max(margin, (vh - bh) / 2), side: "center", arrow: null };
  }

  const centerX = target.x + target.width / 2;
  const centerY = target.y + target.height / 2;
  const room = {
    bottom: vh - (target.y + target.height) - gap - margin,
    right: vw - (target.x + target.width) - gap - margin,
    top: target.y - gap - margin,
    left: target.x - gap - margin,
  };
  const order: Array<Exclude<Side, "center" | "dock-bottom" | "dock-top">> = ["bottom", "top", "right", "left"];
  const fits = order.filter((side) => (side === "bottom" || side === "top" ? room[side] >= bh : room[side] >= bw));
  // A very tall target (a whole sidebar) reads better with the bubble beside it.
  const tall = target.height > vh * 0.5;
  const beside = tall || input.prefer === "right" ? fits.find((s) => s === "right" || s === "left") : undefined;
  const side = beside ?? fits[0];
  if (side === undefined) {
    return { x: Math.max(margin, (vw - bw) / 2), y: Math.max(margin, (vh - bh) / 2), side: "center", arrow: null };
  }
  const arrowPad = 18;
  if (side === "bottom" || side === "top") {
    const x = clamp(centerX - bw / 2, margin, vw - bw - margin);
    const y = side === "bottom" ? target.y + target.height + gap : target.y - gap - bh;
    return { x, y, side, arrow: clamp(centerX - x, arrowPad, bw - arrowPad) };
  }
  const y = clamp(tall ? Math.min(centerY, vh * 0.42) - bh / 2 : centerY - bh / 2, margin, vh - bh - margin);
  const x = side === "right" ? target.x + target.width + gap : target.x - gap - bw;
  return { x, y, side, arrow: clamp(centerY - y, arrowPad, bh - arrowPad) };
}

/** The spotlight hole: the target grown by `pad`, kept inside the viewport. */
export function spotlightRect(target: Rect, viewport: { width: number; height: number }, pad = 6): Rect {
  const left = Math.max(2, target.x - pad);
  const top = Math.max(2, target.y - pad);
  const right = Math.min(viewport.width - 2, target.x + target.width + pad);
  const bottom = Math.min(viewport.height - 2, target.y + target.height + pad);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
