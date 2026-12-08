// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { FakeCursor, type FrameClock } from "../lib/cursor";
import { appReady } from "../lib/ready";
import { createTourStore } from "../lib/store";

function manualClock() {
  let now = 0;
  let next = 1;
  const callbacks = new Map<number, (time: number) => void>();
  const clock: FrameClock = {
    request(callback) {
      const id = next++;
      callbacks.set(id, callback);
      return id;
    },
    cancel(id) {
      callbacks.delete(id);
    },
    now: () => now,
  };
  return {
    clock,
    pending: () => callbacks.size,
    advance(ms: number) {
      now += ms;
      const due = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of due) callback(now);
    },
  };
}

describe("FakeCursor", () => {
  it("glides to a point and stops scheduling frames when it arrives", async () => {
    const frames = manualClock();
    const element = document.createElement("div");
    const cursor = new FakeCursor(element, document.createElement("div"), { reducedMotion: false, clock: frames.clock, start: { x: 0, y: 0 } });
    const moved = cursor.moveTo({ x: 100, y: 0 }, 300);
    for (let i = 0; i < 40 && frames.pending(); i++) frames.advance(16);
    expect(await moved).toBe(true);
    expect(cursor.current).toEqual({ x: 100, y: 0 });
    expect(frames.pending()).toBe(0);
  });

  it("dispose cancels a running move and pending frames", async () => {
    const frames = manualClock();
    const cursor = new FakeCursor(document.createElement("div"), document.createElement("div"), { reducedMotion: false, clock: frames.clock, start: { x: 0, y: 0 } });
    const moved = cursor.moveTo({ x: 500, y: 500 }, 600);
    frames.advance(16);
    cursor.dispose();
    expect(await moved).toBe(false);
    expect(frames.pending()).toBe(0);
    expect(await cursor.moveTo({ x: 1, y: 1 })).toBe(false);
  });

  it("jumps without animation when motion is reduced", async () => {
    const frames = manualClock();
    const element = document.createElement("div");
    const cursor = new FakeCursor(element, document.createElement("div"), { reducedMotion: true, clock: frames.clock, start: { x: 0, y: 0 } });
    expect(await cursor.moveTo({ x: 40, y: 30 })).toBe(true);
    expect(frames.pending()).toBe(0);
    expect(element.style.transform).toContain("40.0px");
  });
});

describe("tour store", () => {
  it("does not notify while closed, and a replay gets a new run", () => {
    const store = createTourStore();
    let calls = 0;
    store.subscribe(() => calls++);
    store.close();
    expect(calls).toBe(0);
    store.start("button");
    const first = store.getState().run;
    store.start("auto");
    expect(store.getState().run).toBe(first);
    store.close();
    store.start("button");
    expect(store.getState().run).toBe(first + 1);
  });
});

describe("appReady", () => {
  it("waits for the main app and for open dialogs to close", () => {
    document.body.innerHTML = "";
    expect(appReady(document)).toBe(false);
    document.body.innerHTML = `<div data-app-shell><div data-sidebar="sidebar"></div></div>`;
    expect(appReady(document)).toBe(true);
    document.body.innerHTML += `<div data-person-approval-pending></div>`;
    expect(appReady(document)).toBe(false);
    document.body.innerHTML = `<div data-app-shell><div data-sidebar="sidebar"></div></div><div role="dialog" aria-modal="true" id="d"></div>`;
    const dialog = document.getElementById("d")!;
    dialog.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200, toJSON() {} }) as DOMRect;
    expect(appReady(document)).toBe(false);
  });
});
