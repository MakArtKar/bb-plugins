import { describe, expect, it } from "vitest";
import { navRailLabelsCss } from "./NavRailLabels.js";

describe("navRailLabelsCss", () => {
  it("captions every rail button with its title by default", () => {
    const css = navRailLabelsCss({});
    expect(css).toContain("content: attr(aria-label);");
    expect(css).toContain('button[aria-label^="Settings"]::after {\n  content: "Settings";');
  });

  it("overrides plugin items and bb's fixed buttons", () => {
    const css = navRailLabelsCss({
      "ml-watch/runs": "Runs",
      "__bb__/home": "Дом",
    });
    expect(css).toContain(
      '[data-nav-rail-item="ml-watch/runs"] button::after { content: "Runs"; }',
    );
    expect(css).toContain(
      'button[aria-label="Home"]::after { content: "Дом"; }',
    );
  });

  it("escapes quotes and backslashes", () => {
    expect(navRailLabelsCss({ 'a"b/c': 'x"\\y' })).toContain(
      '[data-nav-rail-item="a\\"b/c"] button::after { content: "x\\"\\\\y"; }',
    );
  });
});
