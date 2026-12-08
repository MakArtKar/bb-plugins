import { describe, expect, it } from "vitest";
import { placeBubble, spotlightRect } from "../lib/placement";

const viewport = { width: 1440, height: 900 };
const bubble = { width: 344, height: 220 };

describe("placeBubble", () => {
  it("centres the bubble when there is no target", () => {
    const placement = placeBubble({ target: null, bubble, viewport, compact: false });
    expect(placement.side).toBe("center");
    expect(placement.x).toBe((1440 - 344) / 2);
  });

  it("goes below a target at the top and stays inside the viewport", () => {
    const placement = placeBubble({ target: { x: 1396, y: 10, width: 28, height: 28 }, bubble, viewport, compact: false });
    expect(placement.side).toBe("bottom");
    expect(placement.x + bubble.width).toBeLessThanOrEqual(1440 - 12);
    expect(placement.arrow).toBeGreaterThan(bubble.width / 2);
  });

  it("goes above a target at the bottom", () => {
    const placement = placeBubble({ target: { x: 600, y: 800, width: 120, height: 32 }, bubble, viewport, compact: false });
    expect(placement.side).toBe("top");
    expect(placement.y + bubble.height).toBeLessThanOrEqual(800);
  });

  it("puts the bubble beside a tall target such as the sidebar", () => {
    const placement = placeBubble({ target: { x: 48, y: 48, width: 271, height: 805 }, bubble, viewport, compact: false });
    expect(placement.side).toBe("right");
    expect(placement.x).toBeGreaterThanOrEqual(48 + 271);
  });

  it("on a phone goes below a target near the top and above a target near the bottom", () => {
    const phone = { width: 390, height: 844 };
    const high = placeBubble({ target: { x: 12, y: 6, width: 36, height: 36 }, bubble: { width: 366, height: 250 }, viewport: phone, compact: true });
    expect(high.side).toBe("bottom");
    expect(high.y).toBeGreaterThanOrEqual(42);
    const low = placeBubble({ target: { x: 16, y: 650, width: 358, height: 130 }, bubble: { width: 366, height: 250 }, viewport: phone, compact: true });
    expect(low.side).toBe("top");
    expect(low.y + 250).toBeLessThanOrEqual(650);
  });

  it("docks a target taller than half a phone screen to the far edge of the larger side", () => {
    const phone = { width: 390, height: 844 };
    const placement = placeBubble({ target: { x: 0, y: 60, width: 390, height: 520 }, bubble: { width: 366, height: 300 }, viewport: phone, compact: true });
    expect(placement.side).toBe("dock-bottom");
    expect(placement.maxHeight).toBeLessThan(300);
    expect(placement.y + Math.min(300, placement.maxHeight!)).toBe(844 - 12);
  });

  it("keeps clear of safe-area insets and app bars", () => {
    const phone = { width: 390, height: 844 };
    const insets = { top: 47, right: 0, bottom: 84, left: 0 };
    const placement = placeBubble({ target: { x: 12, y: 60, width: 36, height: 36 }, bubble: { width: 366, height: 900 }, viewport: phone, compact: true, insets });
    expect(placement.y + Math.min(900, placement.maxHeight!)).toBeLessThanOrEqual(844 - 84 - 12);
    const top = placeBubble({ target: { x: 16, y: 600, width: 358, height: 100 }, bubble: { width: 366, height: 900 }, viewport: phone, compact: true, insets });
    expect(top.y).toBeGreaterThanOrEqual(47 + 12);
  });

  it("does not centre the bubble over the target on a short landscape phone", () => {
    const placement = placeBubble({ target: { x: 300, y: 150, width: 240, height: 60 }, bubble: { width: 344, height: 300 }, viewport: { width: 844, height: 390 }, compact: false });
    expect(placement.side).not.toBe("center");
    expect(placement.maxHeight).not.toBeNull();
  });
});

describe("spotlightRect", () => {
  it("pads the target but never leaves the viewport", () => {
    expect(spotlightRect({ x: 0, y: 0, width: 100, height: 40 }, viewport, 6)).toEqual({ x: 2, y: 2, width: 104, height: 44 });
  });
});
