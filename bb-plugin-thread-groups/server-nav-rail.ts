import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ALL_GROUPS_ID,
  isNavigationItemInGroup,
  type NavigationGroups,
  type ThreadGroup,
} from "./shared/groups.js";
import type { PreferenceKey, PreferenceValue } from "./shared/preferences.js";

/** Items this plugin moved out of the rail for the active group. */
const HIDDEN_KV_KEY = "nav-rail:hidden-by-group";
const VISIBLE_KEY = "sidebar.visiblePluginPanels";
const ORDER_KEY = "sidebar.pluginPanelOrder";
/** bb shows New thread above the list, not in the rail; it always stays. */
const ALWAYS_VISIBLE = new Set(["__bb__/new-thread"]);
/** bb hides these while sidebar.visiblePluginPanels is null. */
const DEFAULT_HIDDEN = new Set(["__bb__/search-threads"]);

/** Preferences whose change can move rail items in or out of More. */
export const NAV_RAIL_PREFERENCE_KEYS: ReadonlySet<PreferenceKey> = new Set([
  "activeGroup",
  "groups",
  "navigationGroups",
]);

export interface NavRailPlanInput {
  /** bb's sidebar.visiblePluginPanels; null shows every item. */
  visible: readonly string[] | null;
  /** bb's sidebar.pluginPanelOrder: every known item. */
  order: readonly string[];
  /** Items this plugin hid for the previous group. */
  hiddenByGroup: readonly string[];
  activeGroup: string;
  groups: readonly ThreadGroup[];
  navigationGroups: NavigationGroups;
}

export interface NavRailPlan {
  /** The new sidebar.visiblePluginPanels, or undefined to leave it alone. */
  visible: string[] | null | undefined;
  hiddenByGroup: string[];
}

/**
 * Puts back what the previous group hid, then hides the items outside the
 * active group. Items the user hid themselves stay hidden; bb lists every
 * hidden item in the rail's More menu.
 */
export function planNavRail(input: NavRailPlanInput): NavRailPlan {
  const activeGroup = input.groups.some(
    (group) => group.id === input.activeGroup,
  )
    ? input.activeGroup
    : ALL_GROUPS_ID;
  const current =
    input.visible ?? input.order.filter((key) => !DEFAULT_HIDDEN.has(key));
  const base = [...current];
  for (const key of input.hiddenByGroup) {
    if (!base.includes(key)) base.push(key);
  }
  const hiddenByGroup = base.filter(
    (key) =>
      !ALWAYS_VISIBLE.has(key) &&
      !isNavigationItemInGroup(input.navigationGroups, key, activeGroup),
  );
  const next = base.filter((key) => !hiddenByGroup.includes(key));
  const unchanged =
    input.visible === null
      ? hiddenByGroup.length === 0
      : next.length === input.visible.length &&
        next.every((key) => input.visible!.includes(key));
  return { visible: unchanged ? undefined : next, hiddenByGroup };
}

interface PreferenceReader {
  read<Key extends PreferenceKey>(key: Key): Promise<PreferenceValue<Key>>;
}

/**
 * Keeps bb's navigation rail in step with the active group. Runs one sync at
 * a time; a request during a sync runs once more after it.
 */
export function createNavRailSync(bb: BbPluginApi, store: PreferenceReader) {
  let running: Promise<void> | null = null;
  let again = false;

  async function syncOnce(): Promise<void> {
    const [activeGroup, groups, navigationGroups, stored, ui] =
      await Promise.all([
        store.read("activeGroup"),
        store.read("groups"),
        store.read("navigationGroups"),
        bb.storage.kv.get<string[]>(HIDDEN_KV_KEY),
        bb.sdk.system.uiPreferences.list(),
      ]);
    const visibleEntry = ui.preferences[VISIBLE_KEY];
    const plan = planNavRail({
      visible: visibleEntry.value,
      order: ui.preferences[ORDER_KEY].value,
      hiddenByGroup: Array.isArray(stored) ? stored : [],
      activeGroup,
      groups,
      navigationGroups,
    });
    if (plan.visible !== undefined) {
      await bb.sdk.system.uiPreferences.set({
        key: VISIBLE_KEY,
        value: plan.visible,
        expectedRevision: visibleEntry.revision,
      });
    }
    await bb.storage.kv.set(HIDDEN_KV_KEY, plan.hiddenByGroup);
  }

  async function loop(): Promise<void> {
    do {
      again = false;
      try {
        await syncOnce();
      } catch (error) {
        bb.log.warn(
          `cannot sync the navigation rail with the active group: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    } while (again);
    running = null;
  }

  return {
    sync(): Promise<void> {
      if (running !== null) {
        again = true;
        return running;
      }
      running = loop();
      return running;
    },
  };
}
