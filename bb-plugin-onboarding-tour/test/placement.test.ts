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

  it("docks at the bottom on a phone, and at the top when the target is low", () => {
    const phone = { width: 390, height: 844 };
    const high = placeBubble({ target: { x: 12, y: 6, width: 36, height: 36 }, bubble: { width: 366, height: 250 }, viewport: phone, compact: true });
    expect(high.side).toBe("dock-bottom");
    const low = placeBubble({ target: { x: 16, y: 650, width: 358, height: 130 }, bubble: { width: 366, height: 250 }, viewport: phone, compact: true });
    expect(low.side).toBe("dock-top");
  });
});

describe("spotlightRect", () => {
  it("pads the target but never leaves the viewport", () => {
    expect(spotlightRect({ x: 0, y: 0, width: 100, height: 40 }, viewport, 6)).toEqual({ x: 2, y: 2, width: 104, height: 44 });
  });
});
