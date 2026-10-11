import { describe, expect, it } from "vitest";
import { fitOrdered, layoutDag, widestLayer } from "../src/layout";

const options = { nodeWidth: 100, gap: 20 };

describe("layoutDag", () => {
  it("puts each step one layer below its latest dependency", () => {
    const layout = layoutDag(
      [
        { id: "a", deps: [] },
        { id: "b", deps: ["a"] },
        { id: "c", deps: ["a"] },
        { id: "d", deps: ["b", "c"] },
        { id: "e", deps: ["a", "d"] },
      ],
      options,
    );
    const layer = Object.fromEntries(layout.nodes.map((node) => [node.id, node.layer]));
    expect(layer).toEqual({ a: 0, b: 1, c: 1, d: 2, e: 3 });
    expect(layout.layers).toBe(4);
    // a → e skips layers 1 and 2: one virtual point each.
    expect(layout.edges.find((edge) => edge.from === "a" && edge.to === "e")?.via.map((via) => via.layer)).toEqual([1, 2]);
  });

  it("keeps boxes in one layer from overlapping", () => {
    const layout = layoutDag(
      [
        { id: "root", deps: [] },
        ...["x", "y", "z", "w"].map((id) => ({ id, deps: ["root"] })),
        { id: "join", deps: ["x", "y", "z", "w"] },
      ],
      options,
    );
    const xs = layout.nodes.filter((node) => node.layer === 1).map((node) => node.x).sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(120 - 1e-6);
    // A fan-out and fan-in center their root and join over the branches.
    const center = (xs[0]! + xs.at(-1)!) / 2;
    expect(layout.nodes.find((node) => node.id === "root")!.x).toBeCloseTo(center, 0);
    expect(layout.nodes.find((node) => node.id === "join")!.x).toBeCloseTo(center, 0);
  });

  it("orders layers to avoid crossings", () => {
    const layout = layoutDag(
      [
        { id: "a", deps: [] },
        { id: "b", deps: [] },
        { id: "c", deps: ["b"] },
        { id: "d", deps: ["a"] },
      ],
      options,
    );
    const x = Object.fromEntries(layout.nodes.map((node) => [node.id, node.x]));
    expect(Math.sign(x.a! - x.b!)).toBe(Math.sign(x.d! - x.c!));
  });

  it("handles empty input and counts the widest layer", () => {
    expect(layoutDag([], options).nodes).toEqual([]);
    expect(widestLayer([{ id: "a", deps: [] }, { id: "b", deps: [] }, { id: "c", deps: ["a"] }])).toBe(2);
  });
});

describe("fitOrdered", () => {
  it("keeps desired positions that already respect the gaps", () => {
    expect(fitOrdered([0, 50, 200], [0, 50, 50])).toEqual([0, 50, 200]);
  });

  it("spreads items that want the same spot around it", () => {
    expect(fitOrdered([100, 100, 100], [0, 10, 10])).toEqual([90, 100, 110]);
  });
});
