import { describe, expect, it } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";

installTestPluginRuntime();
const { listRailItems } = await import("./RailItemsMenu.js");

describe("listRailItems", () => {
  it("keeps bb's order and skips New thread and stopped plugins", () => {
    const items = listRailItems(
      [
        "__bb__/new-thread",
        "__bb__/extensions",
        "gpu-monitor/gpus",
        "gone/panel",
        "ml-watch/runs",
      ],
      new Map([
        ["gpu-monitor", "GPU Monitor"],
        ["ml-watch", "ML Watch"],
      ]),
      (id) => (id === "ml-watch/runs" ? "ML runs" : null),
    );
    expect(items).toEqual([
      { id: "__bb__/extensions", title: "Plugins" },
      { id: "gpu-monitor/gpus", title: "GPU Monitor" },
      { id: "ml-watch/runs", title: "ML runs" },
    ]);
  });
});
