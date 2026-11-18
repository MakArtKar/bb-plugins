import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandHome, loadRules, stripFrontmatter } from "../lib/prompt";

describe("stripFrontmatter", () => {
  it("drops the YAML block of a skill", () => {
    expect(stripFrontmatter("---\nname: x\ndescription: >-\n  long\n---\n\nRules.\n")).toBe("\nRules.\n");
  });

  it("keeps text without frontmatter", () => {
    expect(stripFrontmatter("Rules.\n---\nmore")).toBe("Rules.\n---\nmore");
  });
});

describe("loadRules", () => {
  const dir = mkdtempSync(join(tmpdir(), "clean-answers-rules-"));

  it("returns the skill body", async () => {
    const path = join(dir, "SKILL.md");
    writeFileSync(path, "---\nname: clean-answers\n---\n\nYou rewrite one chat answer.\n");
    await expect(loadRules(path)).resolves.toBe("You rewrite one chat answer.");
  });

  it("names the path of a missing skill", async () => {
    await expect(loadRules(join(dir, "missing.md"))).rejects.toThrow(`rules not found: ${join(dir, "missing.md")}`);
  });

  it("rejects a skill with frontmatter only", async () => {
    const path = join(dir, "empty.md");
    writeFileSync(path, "---\nname: clean-answers\n---\n");
    await expect(loadRules(path)).rejects.toThrow("empty");
  });
});

describe("expandHome", () => {
  it("expands ~/ only at the start", () => {
    expect(expandHome("~/.agents/x")).toBe(join(homedir(), ".agents/x"));
    expect(expandHome("/tmp/~/x")).toBe("/tmp/~/x");
  });
});
