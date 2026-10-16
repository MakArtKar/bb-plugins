import { describe, expect, it } from "vitest";
import { splitMath } from "./find-math";

const tex = (text: string) =>
  splitMath(text)?.flatMap((part) => (part.kind === "math" ? [part.tex] : [])) ?? [];

describe("splitMath", () => {
  it("finds inline math", () => {
    expect(splitMath("Let $x^2$ be")).toEqual([
      { kind: "text", value: "Let " },
      { kind: "math", tex: "x^2", source: "$x^2$" },
      { kind: "text", value: " be" },
    ]);
    expect(tex("$a$ and $b + c$")).toEqual(["a", "b + c"]);
  });

  it("leaves prices and lone dollars as text", () => {
    expect(splitMath("costs $5 and $10")).toBeNull();
    expect(splitMath("from $ 5 to $ 10")).toBeNull();
    expect(splitMath("just $")).toBeNull();
    expect(splitMath("no dollars")).toBeNull();
    expect(splitMath("raw $...$ text")).toBeNull();
  });

  it("requires no space inside the delimiters", () => {
    expect(splitMath("$x $")).toBeNull();
    expect(tex("$x $y$")).toEqual(["x $y"]);
  });

  it("skips $$ and escaped dollars", () => {
    expect(splitMath("$$x$$")).toBeNull();
    expect(splitMath("\\$x$")).toBeNull();
    expect(tex("$a \\$ b$")).toEqual(["a \\$ b"]);
  });

  it("does not cross paragraphs", () => {
    expect(splitMath("$a\n\nb$")).toBeNull();
    expect(tex("$a\nb$")).toEqual(["a\nb"]);
  });
});
