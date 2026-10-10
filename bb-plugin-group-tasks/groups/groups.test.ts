import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  GROUPS_CHANGED_CHANNEL,
  NO_GROUP_FILTER,
  groupFilterFromPreferences,
  isTrackerProjectVisible,
  type ThreadGroupsPreferences,
} from "./contract";
import { registerGroupFilter } from "./server";

const groups = [
  { id: "ml", name: "ML research" },
  { id: "docs", name: "Documents" },
];

function preferences(
  overrides: Partial<ThreadGroupsPreferences> = {},
): ThreadGroupsPreferences {
  return {
    activeGroup: "ml",
    groups,
    groupAssignments: {
      "project:proj_ml": "ml",
      "project:proj_docs": "docs",
      "project:proj_gone": "deleted-group",
      "thread:thr_loose": "docs",
    },
    ...overrides,
  };
}

describe("groupFilterFromPreferences", () => {
  it("hides only bb projects filed under another existing group", () => {
    expect(groupFilterFromPreferences(preferences())).toEqual({
      activeGroup: { id: "ml", name: "ML research" },
      hiddenBbProjectIds: ["proj_docs"],
    });
  });

  it("does not filter under All or an unknown active group", () => {
    expect(groupFilterFromPreferences(preferences({ activeGroup: "all" }))).toBe(
      NO_GROUP_FILTER,
    );
    expect(
      groupFilterFromPreferences(preferences({ activeGroup: "deleted-group" })),
    ).toBe(NO_GROUP_FILTER);
  });
});

describe("isTrackerProjectVisible", () => {
  const hidden = new Set(["proj_docs"]);

  it("keeps unlinked projects and projects outside the hidden set", () => {
    expect(isTrackerProjectVisible({ linkedBbProjectId: null }, hidden)).toBe(true);
    expect(isTrackerProjectVisible({ linkedBbProjectId: "proj_ml" }, hidden)).toBe(
      true,
    );
    expect(isTrackerProjectVisible({ linkedBbProjectId: "proj_new" }, hidden)).toBe(
      true,
    );
    expect(isTrackerProjectVisible({ linkedBbProjectId: "proj_docs" }, hidden)).toBe(
      false,
    );
  });
});

describe("registerGroupFilter", () => {
  it("reads the active group from thread-groups", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "group-tasks",
      sdk: {
        plugins: {
          callRpc: async () => ({ preferences: preferences() }),
        },
      },
    });
    registerGroupFilter(bb);

    await expect(harness.callRpc("groupFilter", null)).resolves.toEqual({
      activeGroup: { id: "ml", name: "ML research" },
      hiddenBbProjectIds: ["proj_docs"],
    });
    expect(harness.sdk.callsTo("plugins.callRpc")[0]?.[0]).toMatchObject({
      pluginId: "thread-groups",
      method: "listPreferences",
    });
    await harness.dispose();
  });

  it("shows every project and warns once when thread-groups is missing", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "group-tasks",
      sdk: {
        plugins: {
          callRpc: async () => {
            throw new Error("plugin thread-groups is not running");
          },
        },
      },
    });
    registerGroupFilter(bb);

    await expect(harness.callRpc("groupFilter", null)).resolves.toEqual(
      NO_GROUP_FILTER,
    );
    await expect(harness.callRpc("groupFilter", null)).resolves.toEqual(
      NO_GROUP_FILTER,
    );
    expect(
      harness.logEntries.filter((entry) => entry.level === "warn"),
    ).toHaveLength(1);
    await harness.dispose();
  });

  it("tells the app to refetch when thread-groups reports a change", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "group-tasks" });
    registerGroupFilter(bb);

    await expect(harness.callRpc("threadGroupsChanged", null)).resolves.toEqual({
      ok: true,
    });
    expect(harness.realtimeSignals.map((signal) => signal.channel)).toEqual([
      GROUPS_CHANGED_CHANNEL,
    ]);
    await harness.dispose();
  });
});
