import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAtom, useAtomValue } from "jotai";
import { Layers } from "lucide-react";
import { experimental_usePluginId } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  toggleNavigationItemAllGroups,
  toggleNavigationItemGroup,
} from "../../shared/groups.js";
import {
  navigationGroupsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import { ThreadGroupGlyph } from "./group-style.js";

/**
 * bb draws the rail and its right-click menus itself and gives plugins no
 * hook into them. This adds a "Show in groups" section to the menu of a rail
 * item through the DOM: a capture listener notes which `data-nav-rail-item`
 * was right-clicked, and the next frames look for bb's menu labelled
 * "<title> panel options" or "<title> options". If bb changes that markup,
 * the menu simply has no section; the group tile menu still works.
 */
const RAIL_ITEM = '[data-testid="app-nav-rail"] [data-nav-rail-item]';
const MENU = '[role="menu"][data-radix-menu-content][data-state="open"]';
const FIND_MENU_FRAMES = 30;
const CLOSED_CHECK_MS = 250;

interface MenuTarget {
  itemId: string;
  menu: HTMLElement;
  container: HTMLElement;
}

function railItemTitle(item: HTMLElement): string | null {
  const button = item.querySelector("button");
  const label = button?.getAttribute("aria-label");
  if (!label) return null;
  return button?.hasAttribute("aria-keyshortcuts")
    ? label.replace(/\s\([^)]*\)$/, "")
    : label;
}

function findItemMenu(title: string): HTMLElement | null {
  for (const menu of document.querySelectorAll<HTMLElement>(MENU)) {
    const label = menu.getAttribute("aria-label");
    if (label === `${title} panel options` || label === `${title} options`) {
      return menu;
    }
  }
  return null;
}

function useRailItemMenuTarget(): MenuTarget | null {
  const pluginId = experimental_usePluginId();
  const [target, setTarget] = useState<MenuTarget | null>(null);

  useEffect(() => {
    let frame = 0;
    function onContextMenu(event: MouseEvent) {
      const item =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(RAIL_ITEM)
          : null;
      const itemId = item?.dataset.navRailItem;
      const title = item ? railItemTitle(item) : null;
      if (!itemId || title === null) return;
      cancelAnimationFrame(frame);
      let frames = 0;
      const find = () => {
        const menu = findItemMenu(title);
        if (menu === null) {
          if (++frames < FIND_MENU_FRAMES) frame = requestAnimationFrame(find);
          return;
        }
        const container = document.createElement("div");
        container.dataset.threadGroupsRailMenu = itemId;
        // The plugin's CSS applies only under its own root.
        container.dataset.bbPlugin = pluginId;
        menu.append(container);
        setTarget({ itemId, menu, container });
      };
      frame = requestAnimationFrame(find);
    }
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu, true);
      cancelAnimationFrame(frame);
    };
  }, [pluginId]);

  useEffect(() => {
    if (target === null) return;
    const timer = window.setInterval(() => {
      if (!target.menu.isConnected) setTarget(null);
    }, CLOSED_CHECK_MS);
    return () => {
      window.clearInterval(timer);
      target.container.remove();
    };
  }, [target]);

  return target;
}

function GroupRow({
  checked,
  glyph,
  label,
  onToggle,
  onOnly,
}: {
  checked: boolean;
  glyph: ReactNode;
  label: string;
  onToggle: () => void;
  onOnly?: () => void;
}) {
  return (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-label={label}
      tabIndex={-1}
      className="group/row relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-[0.3125rem] text-xs outline-none hover:bg-state-hover focus-visible:bg-state-hover"
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onToggle();
      }}
    >
      {glyph}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {onOnly ? (
        <button
          type="button"
          aria-label={`Only ${label}`}
          className="invisible rounded px-1 text-[11px] text-muted-foreground hover:bg-state-active hover:text-foreground group-hover/row:visible"
          onClick={(event) => {
            event.stopPropagation();
            onOnly();
          }}
        >
          only
        </button>
      ) : null}
      <Icon
        name="Check"
        aria-hidden="true"
        className={cn("size-3.5", !checked && "invisible")}
      />
    </div>
  );
}

function ShowInGroups({ itemId }: { itemId: string }) {
  const groups = useAtomValue(threadGroupsAtom);
  const [navigationGroups, setNavigationGroups] = useAtom(navigationGroupsAtom);
  if (groups.length === 0) return null;
  const selected = navigationGroups[itemId];
  const allGroupIds = groups.map((group) => group.id);
  return (
    <div role="group" aria-label="Show in groups">
      <div role="separator" className="-mx-1 my-1 h-px bg-muted" />
      <div className="px-2 pt-1 pb-0.5 text-[11px] text-muted-foreground">
        Show in groups
      </div>
      <GroupRow
        checked={selected === undefined}
        glyph={<Layers aria-hidden="true" strokeWidth={1.5} className="size-4" />}
        label="All groups"
        onToggle={() =>
          setNavigationGroups((current) =>
            toggleNavigationItemAllGroups(current, itemId),
          )
        }
      />
      {groups.map((group) => (
        <GroupRow
          key={group.id}
          checked={selected === undefined || selected.includes(group.id)}
          glyph={<ThreadGroupGlyph group={group} />}
          label={group.name}
          onToggle={() =>
            setNavigationGroups((current) =>
              toggleNavigationItemGroup(current, itemId, group.id, allGroupIds),
            )
          }
          onOnly={() =>
            setNavigationGroups((current) => ({
              ...current,
              [itemId]: [group.id],
            }))
          }
        />
      ))}
    </div>
  );
}

/** "Show in groups" in the right-click menu of a navigation rail item. */
export function RailItemGroupsMenu() {
  const target = useRailItemMenuTarget();
  return target === null
    ? null
    : createPortal(<ShowInGroups itemId={target.itemId} />, target.container);
}
