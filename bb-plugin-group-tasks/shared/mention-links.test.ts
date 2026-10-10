import { describe, expect, it } from "vitest";
import {
  escapeMentionLabel,
  findMentionLinks,
  markdownToAgentText,
  markdownToPromptText,
  mentionHref,
  parseMentionHref,
  type MentionResource,
} from "./mention-links";

describe("mention hrefs", () => {
  const resources: Array<[string, MentionResource]> = [
    ["task", { kind: "task", key: "PROD-12" }],
    ["thread", { kind: "thread", threadId: "thr_a82u8wp8qq" }],
    ["project", { kind: "project", projectId: "proj_w8gjsde6sp" }],
    ["section", { kind: "section", sectionId: "sec_9x2" }],
    [
      "file with spaces and unicode",
      { kind: "path", path: "docs/Отчёт (v2) #1.md", entryKind: "file" },
    ],
    [
      "dotted directory",
      { kind: "path", path: ".github/workflows", entryKind: "directory" },
    ],
    [
      "namespaced skill",
      {
        kind: "skill",
        name: "bb-global-skills:tasks",
        source: "skill",
        origin: "user",
        argumentHint: null,
      },
    ],
    [
      "project command with a hint",
      {
        kind: "skill",
        name: "review",
        source: "command",
        origin: "project",
        argumentHint: "<pr number> & notes",
      },
    ],
    [
      "plugin item",
      {
        kind: "plugin",
        pluginId: "linear",
        itemId: "issue:ENG-42/sub?x",
        icon: "Linear",
      },
    ],
    [
      "plugin item without icon",
      { kind: "plugin", pluginId: "plugin-api-docs", itemId: "surface:x", icon: null },
    ],
  ];

  it.each(resources)("round-trips a %s", (_name, resource) => {
    const href = mentionHref(resource);
    expect(href).not.toMatch(/[\s()]/);
    expect(parseMentionHref(href)).toEqual(resource);
  });

  it("rejects other links", () => {
    expect(parseMentionHref("https://example.com")).toBeNull();
    expect(parseMentionHref("bbthread://")).toBeNull();
    expect(parseMentionHref("bbplugin://linear")).toBeNull();
  });
});

describe("findMentionLinks", () => {
  it("finds mention links with escaped labels and skips other links", () => {
    const label = "Fix [login] \\ flow";
    const markdown = `See [${escapeMentionLabel(label)}](bbthread://thr_1), [docs](https://x.dev) and [PROD-1](bbtask://PROD-1).`;
    expect(findMentionLinks(markdown)).toEqual([
      {
        start: 4,
        end: 4 + `[${escapeMentionLabel(label)}](bbthread://thr_1)`.length,
        label,
        resource: { kind: "thread", threadId: "thr_1" },
      },
      expect.objectContaining({
        label: "PROD-1",
        resource: { kind: "task", key: "PROD-1" },
      }),
    ]);
  });
});

const description = [
  "Follow up on [PROD-7](bbtask://PROD-7) after [Fix login](bbthread://thr_1).",
  `Edit [auth.ts](${mentionHref({ kind: "path", path: "src/auth.ts", entryKind: "file" })}) in [src](${mentionHref({ kind: "path", path: "src", entryKind: "directory" })}) of [bb-plugins](bbproject://proj_1) / [Research](bbsection://sec_1).`,
  `Use [review](${mentionHref({ kind: "skill", name: "review", source: "skill", origin: "user", argumentHint: null })}) and see [ENG-42 · Crash](${mentionHref({ kind: "plugin", pluginId: "linear", itemId: "issue:ENG-42", icon: null })}).`,
  "Missing [NOPE-1](bbtask://NOPE-1); self [PROD-1](bbtask://PROD-1).",
].join("\n\n");

describe("markdownToAgentText", () => {
  it("replaces mention links with bb's mention tokens", () => {
    expect(markdownToAgentText(description)).toBe(
      [
        "Follow up on PROD-7 after @thread:thr_1.",
        "Edit @src/auth.ts in @src/ of @project:proj_1 / @section:sec_1.",
        "Use $review and see @ENG-42 · Crash.",
        "Missing NOPE-1; self PROD-1.",
      ].join("\n\n"),
    );
  });
});

describe("markdownToPromptText", () => {
  const options = {
    tasksPluginId: "group-tasks",
    resolveTaskId: (key: string) =>
      ({ "PROD-1": "01SELF", "PROD-7": "01OTHER" })[key] ?? null,
    plainTaskKeys: ["PROD-1"],
  };

  it("emits bb mentions over the serialized tokens", () => {
    const { text, mentions } = markdownToPromptText(description, options);
    expect(text).toBe(
      [
        "Follow up on @PROD-7 after @thread:thr_1.",
        "Edit @src/auth.ts in @src/ of @project:proj_1 / @section:sec_1.",
        "Use $review and see @ENG-42 · Crash.",
        "Missing NOPE-1; self PROD-1.",
      ].join("\n\n"),
    );
    expect(
      mentions.map((mention) => text.slice(mention.start, mention.end)),
    ).toEqual([
      "@PROD-7",
      "@thread:thr_1",
      "@src/auth.ts",
      "@src/",
      "@project:proj_1",
      "@section:sec_1",
      "$review",
      "@ENG-42 · Crash",
    ]);
    expect(mentions.map((mention) => mention.resource)).toEqual([
      {
        kind: "plugin",
        label: "PROD-7",
        pluginId: "group-tasks",
        itemId: "task:01OTHER",
      },
      { kind: "thread", label: "Fix login", threadId: "thr_1" },
      {
        kind: "path",
        label: "auth.ts",
        path: "src/auth.ts",
        source: "workspace",
        entryKind: "file",
      },
      {
        kind: "path",
        label: "src",
        path: "src",
        source: "workspace",
        entryKind: "directory",
      },
      { kind: "project", label: "bb-plugins", projectId: "proj_1" },
      { kind: "section", label: "Research", sectionId: "sec_1" },
      {
        kind: "command",
        label: "review",
        trigger: "$",
        name: "review",
        source: "skill",
        origin: "user",
        argumentHint: null,
      },
      {
        kind: "plugin",
        label: "ENG-42 · Crash",
        pluginId: "linear",
        itemId: "issue:ENG-42",
      },
    ]);
  });

  it("keeps plugin mentions as plain text when asked", () => {
    const { text, mentions } = markdownToPromptText(description, {
      ...options,
      includePluginMentions: false,
    });
    expect(text).toContain("Follow up on PROD-7 after");
    expect(text).toContain("see @ENG-42 · Crash.");
    expect(mentions.map((mention) => mention.resource.kind)).toEqual([
      "thread",
      "path",
      "path",
      "project",
      "section",
      "command",
    ]);
  });

  it("returns markdown without links unchanged", () => {
    expect(markdownToPromptText("Plain **text**.", options)).toEqual({
      text: "Plain **text**.",
      mentions: [],
    });
  });
});
