// @vitest-environment jsdom

import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  installTestPluginRuntime,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import {
  preferenceValueAtom,
  resetPreferencesSyncForTest,
} from "../preferences/preferences-sync.js";

installTestPluginRuntime();
const { RailItemGroupsMenu } = await import("./RailItemGroupsMenu.js");
const { PreferencesSync } = await import("../preferences/PreferencesSync.js");

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
  document.body.innerHTML = "";
});

function Harness({
  children,
  store,
}: {
  children: ReactNode;
  store: ReturnType<typeof createStore>;
}) {
  return <Provider store={store}>{children}</Provider>;
}

/** bb's rail with one item, and the menu bb opens on right-click. */
function mountRail(title: string, itemId: string) {
  const rail = document.createElement("div");
  rail.dataset.testid = "app-nav-rail";
  rail.innerHTML = `<nav><span data-nav-rail-item="${itemId}"><button aria-label="${title}"></button></span></nav>`;
  document.body.append(rail);
  const button = rail.querySelector("button")!;
  const openMenu = () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-radix-menu-content", "");
    menu.dataset.state = "open";
    menu.setAttribute("aria-label", `${title} panel options`);
    document.body.append(menu);
    return menu;
  };
  return { button, openMenu };
}

function renderMenu(navigationGroups: Record<string, string[]> = {}) {
  const store = createStore();
  const slot = renderSlot(
    { component: Harness },
    {
      store,
      children: (
        <>
          <PreferencesSync />
          <RailItemGroupsMenu />
        </>
      ),
    },
    {
      rpc: {
        listPreferences: () => ({
          preferences: {
            groups: [
              { id: "ml", name: "ML research", icon: "flask" },
              { id: "daily", name: "Daily", icon: "sun" },
            ],
            navigationGroups,
          },
        }),
        setPreference: (input: unknown) => input,
      },
    },
  );
  return {
    slot,
    hydrated: () =>
      waitFor(() =>
        expect(store.get(preferenceValueAtom("groups"))).toHaveLength(2),
      ),
  };
}

describe("RailItemGroupsMenu", () => {
  it("adds Show in groups to the right-clicked rail item's menu", async () => {
    const { hydrated } = renderMenu({ "health/health": ["ml"] });
    await hydrated();
    const { button, openMenu } = mountRail("Health", "health/health");
    fireEvent.contextMenu(button);
    const menu = openMenu();
    const section = await waitFor(() =>
      within(menu).getByRole("group", { name: "Show in groups" }),
    );
    const rows = within(section).getAllByRole("menuitemcheckbox");
    expect(
      rows.map((row) => [
        row.getAttribute("aria-label"),
        row.getAttribute("aria-checked"),
      ]),
    ).toEqual([
      ["All groups", "false"],
      ["ML research", "true"],
      ["Daily", "false"],
    ]);
  });

  it("limits the item to one group with only", async () => {
    const { slot, hydrated } = renderMenu();
    await hydrated();
    const { button, openMenu } = mountRail("Health", "health/health");
    fireEvent.contextMenu(button);
    const menu = openMenu();
    const daily = await waitFor(() =>
      within(menu).getByRole("menuitemcheckbox", { name: "Daily" }),
    );
    fireEvent.click(within(daily).getByRole("button", { name: "Only Daily" }));
    await waitFor(() =>
      expect(slot.inspection.rpcCalls).toContainEqual({
        method: "setPreference",
        input: {
          key: "navigationGroups",
          value: { "health/health": ["daily"] },
        },
      }),
    );
  });

  it("leaves other menus alone", async () => {
    const { hydrated } = renderMenu();
    await hydrated();
    const other = document.createElement("button");
    document.body.append(other);
    fireEvent.contextMenu(other);
    const { openMenu } = mountRail("Health", "health/health");
    const menu = openMenu();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(menu).queryByRole("group")).toBeNull();
  });
});
