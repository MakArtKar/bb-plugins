import { describe, expect, it } from "vitest";
import { parseFileLink, relativeToRoot } from "../lib/file-links";

describe("parseFileLink", () => {
  it("reads the path of a file link", () => {
    expect(parseFileLink("file:///home/bb/projects/ml/docs/ideas.md")).toEqual({
      path: "/home/bb/projects/ml/docs/ideas.md",
      location: null,
    });
  });

  it("decodes escaped characters", () => {
    expect(parseFileLink("file:///home/bb/my%20notes/%D0%B8%D0%B4%D0%B5%D0%B8.md")?.path).toBe("/home/bb/my notes/идеи.md");
  });

  it("reads a line and a line range", () => {
    expect(parseFileLink("file:///a/b.py#L12")?.location).toEqual({ kind: "line", line: 12, column: null });
    expect(parseFileLink("file:///a/b.py#L12-L20")?.location).toEqual({ kind: "range", startLine: 12, endLine: 20 });
    expect(parseFileLink("file:///a/b.py#L12-20")?.location).toEqual({ kind: "range", startLine: 12, endLine: 20 });
  });

  it("ignores other links", () => {
    expect(parseFileLink("https://example.com/a.md")).toBeNull();
    expect(parseFileLink("docs/a.md")).toBeNull();
    expect(parseFileLink("file://server/share/a.md")).toBeNull();
  });
});

describe("relativeToRoot", () => {
  it("strips the workspace root", () => {
    expect(relativeToRoot("/home/bb/projects/ml/docs/a.md", "/home/bb/projects/ml")).toBe("docs/a.md");
    expect(relativeToRoot("/home/bb/projects/ml/docs/a.md", "/home/bb/projects/ml/")).toBe("docs/a.md");
  });

  it("rejects paths outside the root", () => {
    expect(relativeToRoot("/home/bb/projects/ml2/a.md", "/home/bb/projects/ml")).toBeNull();
    expect(relativeToRoot("/home/bb/projects/ml", "/home/bb/projects/ml")).toBeNull();
  });
});
