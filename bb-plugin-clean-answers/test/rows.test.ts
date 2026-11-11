import { describe, expect, it } from "vitest";
import { assistantRowKey } from "../lib/rows";

describe("assistantRowKey", () => {
  const id = "thr_a:assistant:kind:assistant|turn:t1|parent:root|item:i5";

  it("keeps a top-level assistant row id", () => {
    expect(assistantRowKey(id, "thr_a")).toBe(id);
  });

  it("strips the prefix of a row nested in a work summary", () => {
    expect(assistantRowKey(`thr_a:t1:work-summary:${id}`, "thr_a")).toBe(id);
  });

  it("rejects other rows and other threads", () => {
    expect(assistantRowKey("thr_a:user-seed:1", "thr_a")).toBeNull();
    expect(assistantRowKey("thr_a:command:i7", "thr_a")).toBeNull();
    expect(assistantRowKey(id, "thr_b")).toBeNull();
  });
});
