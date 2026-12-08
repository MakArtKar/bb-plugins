import { describe, expect, it } from "vitest";
import { approach, closedHole, dimPath, sameHole } from "../lib/hole";

const viewport = { width: 390, height: 844 };

describe("dimPath", () => {
  it("dims the whole viewport when there is no hole", () => {
    expect(dimPath(viewport, null)).toBe("M0 0H390V844H0Z");
    expect(dimPath(viewport, closedHole(viewport))).toBe("M0 0H390V844H0Z");
  });

  it("cuts a rounded hole, with the radius capped by the hole size", () => {
    const path = dimPath(viewport, { x: 10, y: 20, width: 30, height: 10, radius: 18 });
    expect(path.startsWith("M0 0H390V844H0ZM15 20H35A5 5 0 0 1 40 25")).toBe(true);
    expect(path.endsWith("Z")).toBe(true);
  });
});

describe("approach", () => {
  it("moves part of the way each frame and snaps at the end", () => {
    const from = { x: 0, y: 0, width: 0, height: 0, radius: 10 };
    const to = { x: 100, y: 50, width: 40, height: 20, radius: 12 };
    const one = approach(from, to, 16);
    expect(one.x).toBeGreaterThan(0);
    expect(one.x).toBeLessThan(100);
    let hole = from;
    for (let i = 0; i < 120; i++) hole = approach(hole, to, 16);
    expect(sameHole(hole, to)).toBe(true);
  });

  it("jumps at once with a zero time constant", () => {
    const to = { x: 5, y: 5, width: 5, height: 5, radius: 5 };
    expect(approach(closedHole(viewport), to, 16, 0)).toEqual(to);
  });
});
