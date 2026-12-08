// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { buildSteps, SELECTORS, selectSteps, tourButtonKey } from "../lib/steps";
import { candidatesFor, isShown, resolveTarget, targetRect, TOUR_ATTRIBUTE, unionRect, waitForTarget } from "../lib/targets";

/** happy-dom has no layout: give elements a box by hand. */
function box(element: Element, x: number, y: number, width: number, height: number) {
  element.getBoundingClientRect = () => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON() {} }) as DOMRect;
}

function html(markup: string) {
  document.body.innerHTML = markup;
}

/** Every element with a box counts as on top, except those listed as covered. */
function stubHitTest(covered: Element[] = []) {
  document.elementsFromPoint = (x: number, y: number) => {
    const hits: Element[] = [];
    for (const element of document.querySelectorAll("*")) {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) hits.unshift(element);
    }
    return hits.filter((element) => !covered.includes(element));
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("resolveTarget", () => {
  it("takes the first candidate that is visible and skips missing ones", () => {
    html(`<div data-thread-info-access="shared" id="info"></div>`);
    box(document.getElementById("info")!, 900, 150, 130, 20);
    stubHitTest();
    const found = resolveTarget([SELECTORS.headerAccessButton, SELECTORS.headerAccess, SELECTORS.infoAccess], document);
    expect(found?.selector).toBe(SELECTORS.infoAccess);
    expect(found?.element.id).toBe("info");
  });

  it("returns null when nothing matches, so the bubble is centred", () => {
    html(`<div></div>`);
    expect(resolveTarget([SELECTORS.presence, SELECTORS.messageAuthor], document)).toBeNull();
  });

  it("skips matches inside an inert subtree (the closed phone sidebar)", () => {
    html(`<div inert><div data-sidebar-header-slot><button id="a" aria-keyshortcuts="Control+Shift+O"></button></div></div>
          <button id="t" data-sidebar="trigger"></button>`);
    box(document.getElementById("a")!, 60, 4, 180, 40);
    box(document.getElementById("t")!, 12, 6, 36, 36);
    stubHitTest();
    const found = resolveTarget([SELECTORS.newThread, SELECTORS.sidebarTrigger], document);
    expect(found?.element.id).toBe("t");
  });

  it("skips an element covered by something else", () => {
    html(`<button id="m" aria-keyshortcuts="Control+Shift+M"></button><div id="sheet"></div>`);
    const model = document.getElementById("m")!;
    box(model, 100, 700, 100, 30);
    box(document.getElementById("sheet")!, 0, 0, 390, 844);
    document.elementsFromPoint = () => [document.getElementById("sheet")!, model];
    expect(isShown(model)).toBe(false);
  });

  it("looks through the tour's own overlay in the hit test", () => {
    html(`<button id="m" aria-keyshortcuts="Control+Shift+M"></button><div ${TOUR_ATTRIBUTE}><div id="blocker"></div></div>`);
    const model = document.getElementById("m")!;
    box(model, 100, 100, 100, 30);
    document.elementsFromPoint = () => [document.getElementById("blocker")!, model];
    expect(isShown(model)).toBe(true);
  });

  it("skips elements with no size or outside the viewport", () => {
    html(`<li id="a" data-footer-item="builtin:account"></li><li id="b" data-footer-item="builtin:mobile"></li>`);
    box(document.getElementById("a")!, 0, 0, 0, 0);
    box(document.getElementById("b")!, 100, 5000, 32, 32);
    stubHitTest();
    expect(isShown(document.getElementById("a")!)).toBe(false);
    expect(isShown(document.getElementById("b")!)).toBe(false);
  });

  it("an all: selector spotlights the union of every visible match", () => {
    html(`<div data-sidebar="content"><div data-sidebar="group" id="g1"></div><div data-sidebar="group" id="g2"></div></div>`);
    box(document.querySelector('[data-sidebar="content"]')!, 48, 48, 271, 805);
    box(document.getElementById("g1")!, 48, 48, 261, 72);
    box(document.getElementById("g2")!, 48, 130, 261, 100);
    stubHitTest();
    const found = resolveTarget([SELECTORS.threadGroups], document)!;
    expect(found.elements).toHaveLength(2);
    expect(targetRect(found, { width: 1440, height: 900 })).toEqual({ x: 48, y: 48, width: 261, height: 182 });
  });

  it("skips a selector the browser cannot parse and tries the next", () => {
    html(`<div data-people-settings id="p"></div>`);
    box(document.getElementById("p")!, 500, 60, 700, 700);
    stubHitTest();
    expect(resolveTarget(["ul:has(", SELECTORS.peopleSettings], document)?.element.id).toBe("p");
  });

  it("finds the tour button by this plugin's footer key, else the More menu", () => {
    const [own, , more] = buildSteps("onboarding-tour").find((step) => step.id === "finish")!.targets;
    html(`<li id="own" data-footer-item="${tourButtonKey("onboarding-tour")}"></li><button id="sidebar-footer-more"></button>`);
    box(document.getElementById("own")!, 90, 700, 32, 32);
    box(document.getElementById("sidebar-footer-more")!, 200, 700, 32, 32);
    stubHitTest();
    expect(resolveTarget([own!, more!], document)?.element.id).toBe("own");
    document.getElementById("own")!.remove();
    expect(resolveTarget([own!, more!], document)?.element.id).toBe("sidebar-footer-more");
  });
});

describe("candidatesFor", () => {
  const step = { targets: ["a", "b"], compactTargets: ["phone"] };
  it("puts phone-only candidates first on compact screens", () => {
    expect(candidatesFor(step, true)).toEqual(["phone", "a", "b"]);
    expect(candidatesFor(step, false)).toEqual(["a", "b"]);
  });
});

describe("waitForTarget", () => {
  it("waits for a target that appears after navigation", async () => {
    html("");
    stubHitTest();
    setTimeout(() => {
      const element = document.createElement("div");
      element.setAttribute("data-thread-access-picker", "shared");
      document.body.append(element);
      box(element, 900, 180, 150, 32);
    }, 30);
    const found = await waitForTarget([SELECTORS.accessPicker], document, { timeoutMs: 1000, intervalMs: 10 });
    expect(found?.selector).toBe(SELECTORS.accessPicker);
  });

  it("gives up after the timeout and when aborted", async () => {
    html("");
    expect(await waitForTarget([SELECTORS.presence], document, { timeoutMs: 40, intervalMs: 10 })).toBeNull();
    const controller = new AbortController();
    const pending = waitForTarget([SELECTORS.presence], document, { timeoutMs: 5000, intervalMs: 10, signal: controller.signal });
    controller.abort();
    expect(await pending).toBeNull();
  });
});

describe("unionRect", () => {
  it("is null for no rects", () => {
    expect(unionRect([])).toBeNull();
  });
});

describe("selectSteps", () => {
  const all = buildSteps("onboarding-tour");
  it("has 12 to 16 steps with people and a language button", () => {
    const steps = selectSteps(all, { showPeople: true, hasLanguageButton: true });
    expect(steps.length).toBeGreaterThanOrEqual(12);
    expect(steps.length).toBeLessThanOrEqual(16);
    expect(steps[0]!.id).toBe("welcome");
    expect(steps.at(-1)!.id).toBe("finish");
  });

  it("drops the people steps when bb shows no people, and the language step without the plugin", () => {
    const steps = selectSteps(all, { showPeople: false, hasLanguageButton: false }).map((step) => step.id);
    expect(steps).not.toContain("access");
    expect(steps).not.toContain("people");
    expect(steps).not.toContain("language");
    expect(steps).toContain("composer");
  });

  it("every step has Russian and English text", () => {
    for (const step of all) {
      for (const text of [step.title, step.body, step.compactBody, step.missing]) {
        if (!text) continue;
        expect(text.ru.length).toBeGreaterThan(0);
        expect(text.en.length).toBeGreaterThan(0);
      }
    }
  });
});
