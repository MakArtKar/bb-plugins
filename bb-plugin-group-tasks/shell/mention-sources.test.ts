import { afterEach, describe, expect, it, vi } from "vitest";
import { searchPluginMentions } from "./mention-sources.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchPluginMentions", () => {
  it("lists other plugins' items and skips this plugin's own tasks", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        ok: true,
        groups: [
          {
            pluginId: "group-tasks",
            providerId: "task",
            label: "Tasks",
            items: [{ itemId: "task:01A", title: "MLR-5 · Baseline", subtitle: null, icon: null }],
          },
          {
            pluginId: "linear",
            providerId: "issue",
            label: "Linear issues",
            items: [
              { itemId: "issue:ENG-42", title: "ENG-42 · Crash", subtitle: "In Progress", icon: "Linear" },
              { itemId: "issue:blank", title: "  ", subtitle: null, icon: null },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      searchPluginMentions({ query: " eng ", trigger: "#", bbProjectId: "proj_1" }),
    ).resolves.toEqual([
      {
        type: "resource",
        id: "plugin:bbplugin://linear/issue%3AENG-42?icon=Linear",
        group: "Linear issues",
        title: "ENG-42 · Crash",
        subtitle: "In Progress",
        href: "bbplugin://linear/issue%3AENG-42?icon=Linear",
        label: "ENG-42 · Crash",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/plugins/mentions/search?q=eng&trigger=%23&projectId=proj_1",
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("does not search an empty query and swallows failures", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("offline");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      searchPluginMentions({ query: " ", trigger: "@", bbProjectId: null }),
    ).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      searchPluginMentions({ query: "x", trigger: "@", bbProjectId: null }),
    ).resolves.toEqual([]);
  });
});
