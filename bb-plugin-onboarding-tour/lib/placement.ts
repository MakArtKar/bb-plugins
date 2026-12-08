// Where the caption bubble goes relative to the spotlighted element.
import type { Rect } from "./targets";

export type Side = "top" | "bottom" | "left" | "right" | "center" | "dock-bottom" | "dock-top";

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

export interface BubblePlacement {
  x: number;
  y: number;
  side: Side;
  /** Arrow offset along the bubble edge that faces the target, or null. */
  arrow: number | null;
  maxHeight: number | null;
}

export interface PlacementInput {
  target: Rect | null;
  bubble: { width: number; height: number };
  viewport: { width: number; height: number };
  compact: boolean;
  insets?: Insets;
  minHeight?: number;
  /** Space between the target and the bubble. */
  gap?: number;
  /** Space kept free at the viewport edges. */
  margin?: number;
  /** A side to try first. */
  prefer?: "right";
}

export const SHORT_VIEWPORT_MAX_HEIGHT = 560;
export const MIN_CAPTION_HEIGHT = 120;
export const SPOT_PAD = 6;

const ARROW_PAD = 18;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

export function usesStackedLayout(viewport: { width: number; height: number }, compact: boolean): boolean {
  return compact || viewport.height < SHORT_VIEWPORT_MAX_HEIGHT;
}

interface Area {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function freeArea(viewport: { width: number; height: number }, insets: Insets, margin: number): Area {
  return {
    top: insets.top + margin,
    bottom: viewport.height - insets.bottom - margin,
    left: insets.left + margin,
    right: viewport.width - insets.right - margin,
  };
}

export function roomAround(target: Rect, viewport: { width: number; height: number }, insets: Insets, gap: number, margin: number) {
  const area = freeArea(viewport, insets, margin);
  return {
    above: Math.max(0, Math.min(target.y - SPOT_PAD - gap, area.bottom) - area.top),
    below: Math.max(0, area.bottom - Math.max(target.y + target.height + SPOT_PAD + gap, area.top)),
  };
}

function placeStacked(input: PlacementInput, gap: number, margin: number): BubblePlacement {
  const insets = input.insets ?? NO_INSETS;
  const area = freeArea(input.viewport, insets, margin);
  const { width: bw, height: bh } = input.bubble;
  const x = clamp(area.left + (area.right - area.left - bw) / 2, area.left, area.right - bw);
  const target = input.target;
  const areaHeight = area.bottom - area.top;
  if (target === null) {
    const height = Math.min(bh, areaHeight);
    return { x, y: area.top + (areaHeight - height) / 2, side: "center", arrow: null, maxHeight: areaHeight };
  }
  const room = roomAround(target, input.viewport, insets, gap, margin);
  const below = room.below >= room.above;
  const cap = Math.max(below ? room.below : room.above, Math.min(input.minHeight ?? MIN_CAPTION_HEIGHT, areaHeight));
  const height = Math.min(bh, cap);
  if (target.height > input.viewport.height / 2) {
    return below
      ? { x, y: area.bottom - height, side: "dock-bottom", arrow: null, maxHeight: cap }
      : { x, y: area.top, side: "dock-top", arrow: null, maxHeight: cap };
  }
  const arrow = clamp(target.x + target.width / 2 - x, ARROW_PAD, bw - ARROW_PAD);
  if (below) {
    return { x, y: clamp(target.y + target.height + SPOT_PAD + gap, area.top, area.bottom - height), side: "bottom", arrow, maxHeight: cap };
  }
  return { x, y: Math.max(area.top, target.y - SPOT_PAD - gap - height), side: "top", arrow, maxHeight: cap };
}

/**
 * Wide screens: the first side that fits the bubble, in the order below,
 * above, right, left (beside first for tall targets). Phones, short screens,
 * and wide screens where no side fits use the stacked layout: above or below
 * the target, whichever has more room, with the bubble capped to that room so
 * it never covers the target; a target taller than half the screen gets the
 * bubble docked to the far edge of the larger side.
 */
export function placeBubble(input: PlacementInput): BubblePlacement {
  const gap = input.gap ?? 14;
  const margin = input.margin ?? 12;
  const { width: vw, height: vh } = input.viewport;
  const { width: bw, height: bh } = input.bubble;
  const target = input.target;

  if (usesStackedLayout(input.viewport, input.compact)) return placeStacked(input, gap, margin);

  if (target === null) {
    return { x: Math.max(margin, (vw - bw) / 2), y: Math.max(margin, (vh - bh) / 2), side: "center", arrow: null, maxHeight: null };
  }

  const centerX = target.x + target.width / 2;
  const centerY = target.y + target.height / 2;
  const room = {
    bottom: vh - (target.y + target.height) - gap - margin,
    right: vw - (target.x + target.width) - gap - margin,
    top: target.y - gap - margin,
    left: target.x - gap - margin,
  };
  const order: Array<"bottom" | "top" | "right" | "left"> = ["bottom", "top", "right", "left"];
  const fits = order.filter((side) => (side === "bottom" || side === "top" ? room[side] >= bh : room[side] >= bw && vh - 2 * margin >= bh));
  const tall = target.height > vh * 0.5;
  const beside = tall || input.prefer === "right" ? fits.find((s) => s === "right" || s === "left") : undefined;
  const side = beside ?? fits[0];
  if (side === undefined) return placeStacked(input, gap, margin);
  if (side === "bottom" || side === "top") {
    const x = clamp(centerX - bw / 2, margin, vw - bw - margin);
    const y = side === "bottom" ? target.y + target.height + gap : target.y - gap - bh;
    return { x, y, side, arrow: clamp(centerX - x, ARROW_PAD, bw - ARROW_PAD), maxHeight: null };
  }
  const y = clamp(tall ? Math.min(centerY, vh * 0.42) - bh / 2 : centerY - bh / 2, margin, vh - bh - margin);
  const x = side === "right" ? target.x + target.width + gap : target.x - gap - bw;
  return { x, y, side, arrow: clamp(centerY - y, ARROW_PAD, bh - ARROW_PAD), maxHeight: null };
}

export function scrollPlan(input: {
  target: Rect;
  bubbleHeight: number;
  viewport: { width: number; height: number };
  compact: boolean;
  insets?: Insets;
  minHeight?: number;
  gap?: number;
  margin?: number;
}): ScrollBlock | null {
  const { target, viewport } = input;
  const offscreen = target.y < 0 || target.y + target.height > viewport.height;
  if (!usesStackedLayout(viewport, input.compact) || target.height > viewport.height / 2) return offscreen ? "center" : null;
  const room = roomAround(target, viewport, input.insets ?? NO_INSETS, input.gap ?? 14, input.margin ?? 12);
  const need = Math.max(input.minHeight ?? MIN_CAPTION_HEIGHT, Math.min(input.bubbleHeight, viewport.height * 0.45));
  if (!offscreen && Math.max(room.above, room.below) >= need) return null;
  return target.y + target.height / 2 < viewport.height / 2 ? "start" : "end";
}

export type ScrollBlock = "start" | "end" | "center";

export function settleScroll(page: {
  measure(): Rect;
  plan(target: Rect): ScrollBlock | null;
  room(target: Rect): number;
  scroll(block: ScrollBlock): void;
}): ScrollBlock | null {
  const first = page.plan(page.measure());
  if (first === null) return null;
  page.scroll(first);
  if (first === "center") return first;
  const firstTarget = page.measure();
  if (page.plan(firstTarget) === null) return first;
  const second: ScrollBlock = first === "start" ? "end" : "start";
  page.scroll(second);
  const secondTarget = page.measure();
  if (page.plan(secondTarget) === null || page.room(secondTarget) >= page.room(firstTarget)) return second;
  page.scroll(first);
  return first;
}

/** The spotlight hole: the target grown by `pad`, kept inside the viewport. */
export function spotlightRect(target: Rect, viewport: { width: number; height: number }, pad = SPOT_PAD): Rect {
  const left = Math.max(2, target.x - pad);
  const top = Math.max(2, target.y - pad);
  const right = Math.min(viewport.width - 2, target.x + target.width + pad);
  const bottom = Math.min(viewport.height - 2, target.y + target.height + pad);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
