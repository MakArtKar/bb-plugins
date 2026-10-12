import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "./server.js";
import { assignmentKeyFor } from "./server-groups.js";

async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "thread-groups",
    sdk: {
      system: {
        uiPreferences: { list: async () => ({ preferences: {} }) },
      },
    },
  });
  await plugin(bb);
  const run = (...args: string[]) => harness.behavior.runCli(args);
  const listed = async () =>
    JSON.parse((await run("groups", "list", "--json")).stdout) as {
      groups: { id: string; name: string; label?: string; icon: string }[];
      assignments: Record<string, string>;
      activeGroup: string;
    };
  return { run, listed };
}

describe("bb thread-groups groups", () => {
  it("adds, edits, assigns, switches to, and removes a group", async () => {
    const { run, listed } = await setup();
    expect((await run("groups", "list")).stdout).toContain("No groups");

    expect(
      (await run("groups", "add", "ML research", "--icon", "flask", "--color", "blue"))
        .exitCode,
    ).toBe(0);
    expect((await run("groups", "add", "Daily", "--icon", "sun")).exitCode).toBe(0);
    expect((await listed()).groups.map((group) => group.id)).toEqual([
      "ml-research",
      "daily",
    ]);

    expect(
      (await run("groups", "edit", "ml-research", "--label", "ML")).exitCode,
    ).toBe(0);
    expect((await listed()).groups[0]).toMatchObject({ label: "ML", icon: "flask" });

    await run("groups", "assign", "ml-research", "proj_abc", "thr_loose");
    await run("groups", "assign", "daily", "thread:thr_other");
    expect((await listed()).assignments).toEqual({
      "project:proj_abc": "ml-research",
      "thread:thr_loose": "ml-research",
      "thread:thr_other": "daily",
    });
    await run("groups", "assign", "none", "thr_loose");
    expect((await listed()).assignments).not.toHaveProperty("thread:thr_loose");

    await run("groups", "use", "ml-research");
    expect((await listed()).activeGroup).toBe("ml-research");

    await run("groups", "remove", "ml-research");
    const after = await listed();
    expect(after.groups.map((group) => group.id)).toEqual(["daily"]);
    expect(after.assignments).toEqual({ "thread:thr_other": "daily" });
    expect(after.activeGroup).toBe("all");
  });

  it("rejects unknown groups, duplicates, and the reserved id", async () => {
    const { run } = await setup();
    await run("groups", "add", "Daily", "--icon", "sun");
    expect((await run("groups", "add", "Daily again", "--id", "daily")).exitCode).not.toBe(0);
    expect((await run("groups", "add", "All", "--id", "all")).exitCode).not.toBe(0);
    expect((await run("groups", "use", "nope")).exitCode).not.toBe(0);
    expect((await run("groups", "assign", "nope", "proj_x")).exitCode).not.toBe(0);
    expect((await run("groups", "assign", "daily", "something")).exitCode).not.toBe(0);
  });
});

describe("bb thread-groups nav", () => {
  it("limits items to groups, clears them, and forgets deleted groups", async () => {
    const { run } = await setup();
    await run("groups", "add", "ML", "--id", "ml", "--icon", "flask");
    await run("groups", "add", "Daily", "--id", "daily", "--icon", "sun");
    expect((await run("nav", "list")).stdout).toContain("every group");

    expect((await run("nav", "set", "gpu-monitor/gpus", "ml,daily")).exitCode).toBe(0);
    expect((await run("nav", "set", "ml-watch/runs", "ml")).exitCode).toBe(0);
    expect((await run("nav", "set", "linear/board", "none")).exitCode).toBe(0);
    expect((await run("nav", "set", "x/y", "nope")).exitCode).not.toBe(0);
    const listed = async () =>
      JSON.parse((await run("nav", "list", "--json")).stdout) as Record<string, string[]>;
    expect(await listed()).toEqual({
      "gpu-monitor/gpus": ["ml", "daily"],
      "ml-watch/runs": ["ml"],
      "linear/board": [],
    });

    await run("nav", "set", "linear/board", "all");
    await run("groups", "remove", "ml");
    expect(await listed()).toEqual({ "gpu-monitor/gpus": ["daily"] });
  });
});

describe("assignmentKeyFor", () => {
  it("maps ids to assignment keys", () => {
    expect(assignmentKeyFor("proj_1")).toBe("project:proj_1");
    expect(assignmentKeyFor("thr_1")).toBe("thread:thr_1");
    expect(assignmentKeyFor("thread:thr_1")).toBe("thread:thr_1");
    expect(() => assignmentKeyFor("x")).toThrow();
  });
});
