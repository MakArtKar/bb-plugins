import { describe, expect, it } from "vitest";
import { MIN_CAPTION_HEIGHT, NO_INSETS, placeBubble, roomAround, scrollPlan, SPOT_PAD, type Insets } from "../lib/placement";
import type { Rect } from "../lib/targets";

const viewports = [
  { width: 390, height: 844, compact: true },
  { width: 360, height: 740, compact: true },
  { width: 844, height: 390, compact: false },
  { width: 740, height: 360, compact: false },
  { width: 1024, height: 600, compact: false },
  { width: 1440, height: 900, compact: false },
];

const bubbles = [
  { width: 344, height: 160 },
  { width: 366, height: 260 },
  { width: 344, height: 420 },
  { width: 366, height: 900 },
];

const insetsList: Insets[] = [NO_INSETS, { top: 47, right: 0, bottom: 34, left: 0 }, { top: 0, right: 44, bottom: 21, left: 44 }];

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function targets(viewport: { width: number; height: number }): Rect[] {
  const rects: Rect[] = [];
  const sizes = [
    { width: 36, height: 36 },
    { width: Math.min(358, viewport.width - 32), height: 56 },
    { width: Math.min(358, viewport.width - 32), height: 140 },
    { width: viewport.width - 24, height: Math.floor(viewport.height * 0.45) },
  ];
  for (const size of sizes) {
    for (let y = 0; y + size.height <= viewport.height; y += 37) {
      for (const x of [8, Math.floor((viewport.width - size.width) / 2), viewport.width - size.width - 8]) {
        rects.push({ x: Math.max(0, x), y, ...size });
      }
    }
  }
  return rects;
}

function spot(target: Rect): Rect {
  return { x: target.x - SPOT_PAD, y: target.y - SPOT_PAD, width: target.width + 2 * SPOT_PAD, height: target.height + 2 * SPOT_PAD };
}

describe("the caption never covers the target", () => {
  for (const viewport of viewports) {
    it(`${viewport.width}x${viewport.height}`, () => {
      let checked = 0;
      for (const insets of insetsList) {
        for (const bubble of bubbles) {
          for (const target of targets(viewport)) {
            const room = roomAround(target, viewport, insets, 14, 12);
            if (Math.max(room.above, room.below) < MIN_CAPTION_HEIGHT) continue;
            const placement = placeBubble({ target, bubble, viewport, compact: viewport.compact, insets });
            const height = placement.maxHeight === null ? bubble.height : Math.min(bubble.height, placement.maxHeight);
            const box = { x: placement.x, y: placement.y, width: bubble.width, height };
            expect(overlaps(box, spot(target)), JSON.stringify({ target, bubble, insets, placement })).toBe(false);
            if (placement.maxHeight !== null) {
              expect(box.y).toBeGreaterThanOrEqual(insets.top + 12 - 0.5);
              expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - insets.bottom - 12 + 0.5);
            }
            checked += 1;
          }
        }
      }
      expect(checked).toBeGreaterThan(100);
    });
  }
});

describe("scrollPlan", () => {
  it("leaves a target alone when the caption fits beside it", () => {
    const phone = { width: 390, height: 844 };
    expect(scrollPlan({ target: { x: 12, y: 6, width: 36, height: 36 }, bubbleHeight: 300, viewport: phone, compact: true })).toBeNull();
  });

  it("scrolls a mid-screen target to an edge on a short screen, after which the caption fits", () => {
    const viewport = { width: 844, height: 390 };
    const target = { x: 100, y: 130, width: 600, height: 90 };
    const block = scrollPlan({ target, bubbleHeight: 300, viewport, compact: false });
    expect(block).toBe("start");
    const scrolled = { ...target, y: 0 };
    const placement = placeBubble({ target: scrolled, bubble: { width: 344, height: 300 }, viewport, compact: false });
    const height = Math.min(300, placement.maxHeight ?? 300);
    expect(overlaps({ x: placement.x, y: placement.y, width: 344, height }, spot(scrolled))).toBe(false);
  });

  it("centres a target that is off screen", () => {
    expect(scrollPlan({ target: { x: 10, y: 900, width: 40, height: 40 }, bubbleHeight: 200, viewport: { width: 390, height: 844 }, compact: true })).toBe("end");
    expect(scrollPlan({ target: { x: 10, y: 1000, width: 40, height: 40 }, bubbleHeight: 200, viewport: { width: 1440, height: 900 }, compact: false })).toBe("center");
  });
});
