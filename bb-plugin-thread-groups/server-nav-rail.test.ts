import { describe, expect, it } from "vitest";
import { planNavRail, type NavRailPlanInput } from "./server-nav-rail.js";

const ORDER = [
  "__bb__/new-thread",
  "__bb__/search-threads",
  "__bb__/extensions",
  "__bb__/skills",
  "gpu-monitor/gpus",
  "group-tasks/tasks",
  "ml-watch/runs",
];

function plan(overrides: Partial<NavRailPlanInput>) {
  return planNavRail({
    visible: ORDER.filter((key) => key !== "__bb__/search-threads"),
    order: ORDER,
    hiddenByGroup: [],
    activeGroup: "docs",
    groups: [
      { id: "ml", name: "ML", icon: "flask" },
      { id: "docs", name: "Docs", icon: "file-text" },
    ],
    navigationGroups: {
      "gpu-monitor/gpus": ["ml"],
      "ml-watch/runs": ["ml"],
      "__bb__/extensions": [],
    },
    ...overrides,
  });
}

describe("planNavRail", () => {
  it("moves items outside the active group into More", () => {
    expect(plan({})).toEqual({
      visible: [
        "__bb__/new-thread",
        "__bb__/skills",
        "group-tasks/tasks",
      ],
      hiddenByGroup: ["__bb__/extensions", "gpu-monitor/gpus", "ml-watch/runs"],
    });
  });

  it("brings back what the previous group hid", () => {
    const result = plan({
      activeGroup: "ml",
      visible: ["__bb__/new-thread", "__bb__/skills", "group-tasks/tasks"],
      hiddenByGroup: ["__bb__/extensions", "gpu-monitor/gpus", "ml-watch/runs"],
    });
    expect(result.visible).toEqual([
      "__bb__/new-thread",
      "__bb__/skills",
      "group-tasks/tasks",
      "gpu-monitor/gpus",
      "ml-watch/runs",
    ]);
    expect(result.hiddenByGroup).toEqual(["__bb__/extensions"]);
  });

  it("shows everything under All and for a deleted group", () => {
    for (const activeGroup of ["all", "gone"]) {
      const result = plan({
        activeGroup,
        visible: ["__bb__/new-thread"],
        hiddenByGroup: ["gpu-monitor/gpus"],
      });
      expect(result).toEqual({
        visible: ["__bb__/new-thread", "gpu-monitor/gpus"],
        hiddenByGroup: [],
      });
    }
  });

  it("keeps items the user hid and never hides New thread", () => {
    const result = plan({
      visible: ["group-tasks/tasks"],
      navigationGroups: { "__bb__/new-thread": ["ml"] },
    });
    expect(result).toEqual({ visible: undefined, hiddenByGroup: [] });
  });

  it("leaves a null setting alone until a group hides something", () => {
    expect(plan({ visible: null, navigationGroups: {} })).toEqual({
      visible: undefined,
      hiddenByGroup: [],
    });
    expect(
      plan({ visible: null, navigationGroups: { "ml-watch/runs": ["ml"] } })
        .visible,
    ).toEqual([
      "__bb__/new-thread",
      "__bb__/extensions",
      "__bb__/skills",
      "gpu-monitor/gpus",
      "group-tasks/tasks",
    ]);
  });
});
