import { describe, expect, it, vi } from "vitest";
import { humanDelay, startTyping, type DraftSnapshot, type DraftWriter } from "../lib/typing";

function fakeComposer(initial: DraftSnapshot) {
  let draft = { ...initial };
  const writes: string[] = [];
  const writer: DraftWriter = {
    read: () => ({ ...draft }),
    write(text) {
      writes.push(text);
      draft = { text, mentions: [], isEmpty: text.trim() === "" };
    },
    restore(snapshot) {
      draft = { ...snapshot };
    },
  };
  return { writer, writes, current: () => draft };
}

describe("startTyping", () => {
  it("types one character at a time and restores the empty draft on cleanup", async () => {
    vi.useFakeTimers();
    const composer = fakeComposer({ text: "", mentions: [], isEmpty: true });
    const session = startTyping(composer.writer, "Hi!", { delay: () => 10 });
    await vi.advanceTimersByTimeAsync(35);
    expect(await session.done).toBe("typed");
    expect(composer.writes).toEqual(["H", "Hi", "Hi!"]);
    expect(composer.current().text).toBe("Hi!");
    session.cleanup();
    expect(composer.current()).toEqual({ text: "", mentions: [], isEmpty: true });
    vi.useRealTimers();
  });

  it("cleanup in the middle stops the timers and writes nothing more", async () => {
    vi.useFakeTimers();
    const composer = fakeComposer({ text: "", mentions: [], isEmpty: true });
    const session = startTyping(composer.writer, "Hello", { delay: () => 10 });
    await vi.advanceTimersByTimeAsync(25);
    expect(composer.writes).toEqual(["H", "He"]);
    session.cleanup();
    expect(await session.done).toBe("cancelled");
    expect(composer.current().text).toBe("");
    await vi.advanceTimersByTimeAsync(200);
    expect(composer.writes).toEqual(["H", "He"]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("never touches a draft the person already wrote", async () => {
    const composer = fakeComposer({ text: "my own words", mentions: [{ id: "m" }], isEmpty: false });
    const session = startTyping(composer.writer, "Hello", { delay: () => 10 });
    expect(await session.done).toBe("skipped-draft");
    session.cleanup();
    expect(composer.writes).toEqual([]);
    expect(composer.current().text).toBe("my own words");
  });

  it("restores mentions of the original draft", async () => {
    vi.useFakeTimers();
    const original = { text: " ", mentions: [], isEmpty: true };
    const composer = fakeComposer(original);
    const session = startTyping(composer.writer, "ab", { delay: () => 5 });
    await vi.advanceTimersByTimeAsync(20);
    session.cleanup();
    session.cleanup();
    expect(composer.current()).toEqual(original);
    vi.useRealTimers();
  });

  it("types everything at once with reduced motion", async () => {
    const composer = fakeComposer({ text: "", mentions: [], isEmpty: true });
    const session = startTyping(composer.writer, "Hello", { delay: () => 0 });
    expect(await session.done).toBe("typed");
    expect(composer.writes).toEqual(["Hello"]);
  });

  it("reports failure when the composer is unavailable", async () => {
    const session = startTyping(
      { read: () => { throw new Error("gone"); }, write() {}, restore() {} },
      "Hi",
      { delay: () => 10 },
    );
    expect(await session.done).toBe("failed");
    expect(session.dirty).toBe(false);
  });

  it("restore survives a composer that went away", async () => {
    vi.useFakeTimers();
    let alive = true;
    const writer: DraftWriter = {
      read: () => ({ text: "", mentions: [], isEmpty: true }),
      write() {
        if (!alive) throw new Error("gone");
      },
      restore() {
        throw new Error("This composer is no longer available");
      },
    };
    const session = startTyping(writer, "abc", { delay: () => 5 });
    await vi.advanceTimersByTimeAsync(6);
    alive = false;
    expect(() => session.cleanup()).not.toThrow();
    vi.useRealTimers();
  });
});

describe("humanDelay", () => {
  it("pauses after punctuation", () => {
    expect(humanDelay(5, "x", ",")).toBeGreaterThan(humanDelay(5, "x", "a"));
  });
});
