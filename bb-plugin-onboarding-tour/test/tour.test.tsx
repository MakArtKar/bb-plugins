// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_OVERRIDE_KEY } from "../lib/language";

const realPeople = vi.hoisted(() => [
  { id: "per_me", displayName: "Артём Макоян", avatarUrl: null, isOwner: true },
  { id: "per_qwrdd49e3x", displayName: "Approval-test", avatarUrl: null, isOwner: false },
  { id: "per_relative", displayName: "Zinaida Realname", avatarUrl: null, isOwner: false },
]);

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useBbContext: () => ({ threadId: null }),
  useBbNavigate: () => ({ toThread() {}, toCompose() {}, experimental_toSettings() {} }),
  useComposer: () => null,
  experimental_Icon: () => null,
  experimental_usePeople: () => ({ status: "ready", multiplayer: true, showPeople: true, people: realPeople }),
  experimental_useCurrentPerson: () => realPeople[0],
}));

const { Tour } = await import("../components/Tour");

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  window.localStorage.setItem(LANGUAGE_OVERRIDE_KEY, "ru");
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.localStorage.clear();
  vi.useRealTimers();
});

function title(): string {
  return document.querySelector('[data-bbt="title"]')?.textContent ?? "";
}

function nextButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>('[data-bbt="button"][data-variant="primary"]')!;
}

async function clickNext() {
  await act(async () => {
    nextButton().click();
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function openTour(onClose: () => void = () => {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<Tour pluginId="onboarding-tour" onClose={onClose} />));
}

describe("Tour", () => {
  it("stays on «Агент и сила мысли» until Next, even when the model picker is not on screen", async () => {
    await openTour();
    while (title() !== "Агент и сила мысли") {
      const before = title();
      await clickNext();
      expect(title()).not.toBe(before);
    }
    await wait(15_000);
    expect(title()).toBe("Агент и сила мысли");
    await clickNext();
    expect(title()).not.toBe("Агент и сила мысли");
  });

  it("never moves on by itself on any step", async () => {
    const onClose = vi.fn();
    await openTour(onClose);
    const seen: string[] = [];
    for (let guard = 0; guard < 30 && !onClose.mock.calls.length; guard += 1) {
      const current = title();
      seen.push(current);
      await wait(10_000);
      expect(title()).toBe(current);
      await clickNext();
    }
    expect(onClose).toHaveBeenCalledOnce();
    expect(seen).toContain("Агент и сила мысли");
    expect(seen).toContain("Чей аккаунт работает");
    expect(seen).toContain("Кто увидит этот тред");
  });

  it("shows made-up people in its examples, never other real people of the server", async () => {
    const onClose = vi.fn();
    await openTour(onClose);
    const texts: string[] = [];
    for (let guard = 0; guard < 30 && !onClose.mock.calls.length; guard += 1) {
      await wait(5_000);
      texts.push(document.body.textContent ?? "");
      await clickNext();
    }
    const all = texts.join("\n");
    expect(all).not.toContain("Approval-test");
    expect(all).not.toContain("Zinaida");
    expect(all).toContain("Маша");
    expect(all).toContain("Артём Макоян");
  });
});
