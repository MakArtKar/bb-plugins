import { useEffect, useState } from "react";
import { useAtom, useAtomValue } from "jotai";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import {
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  isNavigationItemInGroup,
  toggleNavigationItemGroup,
  type ThreadGroup,
} from "../../shared/groups.js";
import {
  navigationGroupsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";

const BB_PREFIX = "__bb__/";
/** bb shows New thread above the list, not in the rail. */
const NEW_THREAD_ITEM_ID = "__bb__/new-thread";
const BB_ITEM_TITLES: Record<string, string> = {
  "__bb__/search-threads": "Search threads",
  "__bb__/extensions": "Plugins",
  "__bb__/skills": "Skills",
  "__bb__/automations": "Automations",
};
/** Panel titles seen in the rail, for items that sit in More right now. */
const TITLE_CACHE_KEY = "thread-groups:rail-item-titles";

export interface RailItem {
  id: string;
  title: string;
}

function readTitleCache(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(TITLE_CACHE_KEY) ?? "{}",
    );
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/** The title bb's rail shows for an item, without a shortcut suffix. */
function railTitle(itemId: string): string | null {
  const button = document.querySelector(
    `[data-testid="app-nav-rail"] [data-nav-rail-item="${CSS.escape(itemId)}"] button`,
  );
  const label = button?.getAttribute("aria-label");
  if (!label) return null;
  return button?.hasAttribute("aria-keyshortcuts")
    ? label.replace(/\s\([^)]*\)$/, "")
    : label;
}

/**
 * The rail items in bb's saved order, without New thread and without panels
 * of plugins that are not running. `knownTitle` gives the title the rail
 * shows or last showed; otherwise the title is the plugin's name.
 */
export function listRailItems(
  order: readonly string[],
  runningPluginNames: ReadonlyMap<string, string>,
  knownTitle: (itemId: string) => string | null,
): RailItem[] {
  const items: RailItem[] = [];
  for (const id of order) {
    if (id === NEW_THREAD_ITEM_ID) continue;
    const fallback = id.startsWith(BB_PREFIX)
      ? BB_ITEM_TITLES[id]
      : runningPluginNames.get(id.slice(0, id.indexOf("/")));
    if (fallback === undefined) continue;
    items.push({ id, title: knownTitle(id) ?? fallback });
  }
  return items;
}

/**
 * Every rail item bb knows (its saved order) whose plugin runs. bb gives
 * plugins no panel titles, so the title is the one the rail shows, the last
 * one it showed, or the plugin's name.
 */
export function useRailItems(enabled: boolean): readonly RailItem[] | null {
  const sdk = useSdk();
  const [items, setItems] = useState<readonly RailItem[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void Promise.all([sdk.system.uiPreferences.list(), sdk.plugins.list()])
      .then(([ui, plugins]) => {
        if (cancelled) return;
        const pluginNames = new Map(
          plugins.plugins
            .filter((plugin) => plugin.enabled && plugin.status === "running")
            .map((plugin) => [plugin.id, plugin.name ?? plugin.id] as const),
        );
        const cache = readTitleCache();
        const next = listRailItems(
          ui.preferences["sidebar.pluginPanelOrder"].value,
          pluginNames,
          (id) => {
            const seen = railTitle(id);
            if (seen !== null) cache[id] = seen;
            return cache[id] ?? null;
          },
        );
        try {
          window.localStorage.setItem(TITLE_CACHE_KEY, JSON.stringify(cache));
        } catch {}
        setItems(next);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, sdk]);
  return items;
}

/**
 * Tile menu submenu: the rail items this group shows. Unchecked items move
 * into the rail's More menu while the group is active.
 */
export function RailItemsMenu({ group }: { group: ThreadGroup }) {
  const [open, setOpen] = useState(false);
  const items = useRailItems(open);
  const groups = useAtomValue(threadGroupsAtom);
  const [navigationGroups, setNavigationGroups] = useAtom(navigationGroupsAtom);
  const allGroupIds = groups.map((candidate) => candidate.id);
  return (
    <ContextMenuSub open={open} onOpenChange={setOpen}>
      <ContextMenuSubTrigger>
        <Icon name="PanelLeft" aria-hidden="true" />
        Navigation rail
      </ContextMenuSubTrigger>
      <ContextMenuSubContent
        aria-label={`Navigation rail in ${group.name}`}
        className="max-h-[min(28rem,calc(100vh-2rem))] min-w-48 overflow-y-auto"
      >
        {items === null ? (
          <ContextMenuItem disabled>Loading…</ContextMenuItem>
        ) : items.length === 0 ? (
          <ContextMenuItem disabled>No rail items</ContextMenuItem>
        ) : (
          items.map((item) => (
            <ContextMenuCheckboxItem
              key={item.id}
              checked={isNavigationItemInGroup(
                navigationGroups,
                item.id,
                group.id,
              )}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={() =>
                setNavigationGroups((current) =>
                  toggleNavigationItemGroup(
                    current,
                    item.id,
                    group.id,
                    allGroupIds,
                  ),
                )
              }
            >
              {item.title}
            </ContextMenuCheckboxItem>
          ))
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
