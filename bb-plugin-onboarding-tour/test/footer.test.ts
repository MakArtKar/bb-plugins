import { describe, expect, it } from "vitest";
import { placeAfterAccount } from "../lib/footer";

const own = "plugin:onboarding-tour/onboarding-tour";

describe("placeAfterAccount", () => {
  it("puts the button right after the account item of a default footer", () => {
    expect(placeAfterAccount([], [], own)).toEqual(["builtin:account", own]);
  });

  it("inserts after the account item without moving others", () => {
    expect(placeAfterAccount(["builtin:settings", "builtin:account", "builtin:mobile"], [], own)).toEqual([
      "builtin:settings",
      "builtin:account",
      own,
      "builtin:mobile",
    ]);
  });

  it("leaves an order that already has the button, or hides it", () => {
    expect(placeAfterAccount(["builtin:mobile", own], [], own)).toBeNull();
    expect(placeAfterAccount([], [own], own)).toBeNull();
  });
});
