import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { tasksRpcContract } from "../shared/contract";

function command(
  name: string,
  origin: "builtin" | "project" | "user",
  source: "command" | "skill" = "skill",
) {
  return { name, origin, source, description: `${name} help`, argumentHint: null };
}

function setup() {
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      projects: {
        list: async () => [
          { id: "proj_personal", kind: "personal", name: "Personal" },
          { id: "proj_plugins", kind: "standard", name: "bb-plugins" },
          { id: "proj_ml", kind: "standard", name: "ml_research" },
        ],
        paths: async () => ({
          paths: [
            { kind: "file", name: "auth.ts", path: "src/auth.ts", positions: [], score: 2 },
            { kind: "directory", name: "src", path: "src", positions: [], score: 1 },
          ],
          truncated: false,
        }),
        commands: async ({ provider }: { provider: string }) => ({
          commands: [
            command("compact", "builtin", "command"),
            command("review", "project", "command"),
            command(`${provider}-plugins`, "user"),
            command("plugin-authoring", "user"),
          ],
        }),
      },
      threadSections: {
        list: async () => [{ id: "sec_1", name: "Plugin ideas" }],
      },
      providers: {
        list: async () => [
          { id: "offline", available: false },
          { id: "codex", available: true },
        ],
      },
    },
  });
  registerTasksApi(host.bb, createStore(host.bb));
  const search = async (input: {
    query: string;
    bbProjectId: string | null;
    kinds: ("project" | "section" | "path" | "skill")[];
  }) =>
    tasksRpcContract.searchMentionResources.output.parse(
      await host.harness.callRpc("searchMentionResources", input),
    ).items;
  return { ...host, search };
}

describe("searchMentionResources", () => {
  it("finds projects, sections, files, and skills for a query", async () => {
    const { harness, search } = setup();

    const items = await search({
      query: "plugin",
      bbProjectId: "proj_plugins",
      kinds: ["path", "skill", "project", "section"],
    });

    expect(items).toEqual([
      {
        kind: "path",
        title: "auth.ts",
        subtitle: "src/auth.ts",
        label: "auth.ts",
        href: "bbfile://src/auth.ts",
      },
      {
        kind: "path",
        title: "src/",
        subtitle: "src",
        label: "src",
        href: "bbdir://src",
      },
      {
        kind: "skill",
        title: "plugin-authoring",
        subtitle: "plugin-authoring help",
        label: "plugin-authoring",
        href: "bbskill://plugin-authoring?source=skill&origin=user",
      },
      {
        kind: "skill",
        title: "codex-plugins",
        subtitle: "codex-plugins help",
        label: "codex-plugins",
        href: "bbskill://codex-plugins?source=skill&origin=user",
      },
      {
        kind: "project",
        title: "bb-plugins",
        subtitle: null,
        label: "bb-plugins",
        href: "bbproject://proj_plugins",
      },
      {
        kind: "section",
        title: "Plugin ideas",
        subtitle: null,
        label: "Plugin ideas",
        href: "bbsection://sec_1",
      },
    ]);
    expect(harness.sdk.callsTo("projects.paths")).toEqual([
      [
        {
          projectId: "proj_plugins",
          query: "plugin",
          includeDirectories: "true",
          includeFiles: "true",
          limit: "6",
        },
      ],
    ]);
    expect(harness.sdk.callsTo("projects.commands")).toEqual([
      [{ projectId: "proj_plugins", provider: "codex" }],
    ]);
    await harness.dispose();
  });

  it("lists skills of the personal project without a linked project and skips builtins", async () => {
    const { harness, search } = setup();

    const items = await search({ query: "", bbProjectId: null, kinds: ["skill", "path"] });

    expect(items.map((item) => item.title)).toEqual([
      "review",
      "codex-plugins",
      "plugin-authoring",
    ]);
    expect(harness.sdk.callsTo("projects.commands")).toEqual([
      [{ projectId: "proj_personal", provider: "codex" }],
    ]);
    expect(harness.sdk.callsTo("projects.paths")).toEqual([]);
    await harness.dispose();
  });

  it("drops a failing source and keeps the others", async () => {
    const { harness, search } = setup();
    harness.sdk.stub("threadSections.list", async () => {
      throw new Error("sections unavailable");
    });

    const items = await search({
      query: "ml",
      bbProjectId: null,
      kinds: ["section", "project"],
    });

    expect(items.map((item) => item.href)).toEqual(["bbproject://proj_ml"]);
    await harness.dispose();
  });
});
