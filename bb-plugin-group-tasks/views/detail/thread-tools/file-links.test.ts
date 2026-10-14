import { describe, expect, it } from "vitest";
import { fileLinkTarget } from "./file-links.js";

const workspace = { environmentId: "env_1", hostId: "host_1", root: "/repo" };

describe("fileLinkTarget", () => {
  it("opens a file in the workspace as a workspace file", () => {
    expect(fileLinkTarget("/repo/src/a.ts", workspace)).toEqual({
      target: { kind: "workspace", environmentId: "env_1", path: "src/a.ts" },
      location: null,
    });
  });

  it("reads line suffixes and file URLs", () => {
    expect(fileLinkTarget("/repo/a.ts:12", workspace)?.location).toEqual({
      kind: "line",
      line: 12,
      column: null,
    });
    expect(fileLinkTarget("file:///repo/a.ts#L3-L9", workspace)).toEqual({
      target: { kind: "workspace", environmentId: "env_1", path: "a.ts" },
      location: { kind: "range", startLine: 3, endLine: 9 },
    });
    expect(fileLinkTarget("vscode://file/repo/a.ts:4:2", workspace)?.location)
      .toEqual({ kind: "line", line: 4, column: null });
  });

  it("resolves relative paths against the workspace root", () => {
    expect(fileLinkTarget("docs/My%20file.md", workspace)?.target).toEqual({
      kind: "workspace",
      environmentId: "env_1",
      path: "docs/My file.md",
    });
    expect(fileLinkTarget("../outside.md", workspace)?.target).toEqual({
      kind: "host",
      hostId: "host_1",
      path: "/outside.md",
    });
  });

  it("opens files outside the workspace on the host", () => {
    expect(fileLinkTarget("/tmp/out.log", workspace)?.target).toEqual({
      kind: "host",
      hostId: "host_1",
      path: "/tmp/out.log",
    });
  });

  it("opens folders like files", () => {
    for (const href of ["/repo/src", "/repo/src/", "src", "./src/", "file:///repo/src"]) {
      expect(fileLinkTarget(href, workspace)?.target).toEqual({
        kind: "workspace",
        environmentId: "env_1",
        path: "src",
      });
    }
    expect(fileLinkTarget("/tmp/logs/", workspace)?.target).toEqual({
      kind: "host",
      hostId: "host_1",
      path: "/tmp/logs",
    });
    // A bare folder outside the workspace may be an app route.
    expect(fileLinkTarget("/tmp/logs", workspace)).toBeNull();
  });

  it("ignores URLs, app routes, and anchors", () => {
    for (const href of [
      "https://example.com/a.ts",
      "//cdn.example.com/a.js",
      "/projects/proj_1/threads/thr_1",
      "#section",
      "mailto:a@b.c",
    ]) {
      expect(fileLinkTarget(href, workspace)).toBeNull();
    }
  });
});
