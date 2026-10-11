import { useCallback } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { usePolled } from "./data.js";

type Sdk = ReturnType<typeof useSdk>;
type TabsArea = Sdk["threads"]["tabs"];
export type ThreadTabs = Awaited<ReturnType<TabsArea["get"]>>;
/** One tab of the thread's right panel, as bb stores it on the server. */
export type ThreadTab = ThreadTabs["tabs"][number];
type UpdateTabs = Parameters<TabsArea["update"]>[0]["tabs"];

// The thread page polls nothing for us, so this refetches often enough that
// a tab opened on the thread page shows up here quickly.
const REFRESH_MS = 3_000;

export interface ThreadTabsState {
  tabs: readonly ThreadTab[];
  loaded: boolean;
  error: string | null;
  /** Replaces the tab list, retrying once on a revision conflict. */
  change: (edit: (tabs: readonly ThreadTab[]) => ThreadTab[]) => Promise<void>;
}

// The thread's right-panel tabs (cmd+J on the thread page). The task side
// panel reads and writes the same list, so a tab opened in either place
// shows in both.
export function useThreadTabs(threadId: string): ThreadTabsState {
  const sdk = useSdk();
  const tabs = usePolled(
    (signal) => sdk.threads.tabs.get({ threadId, signal }),
    [sdk, threadId],
    REFRESH_MS,
  );
  const { refresh } = tabs;

  const change = useCallback(
    async (edit: (tabs: readonly ThreadTab[]) => ThreadTab[]) => {
      for (let attempt = 0; ; attempt += 1) {
        const current = await sdk.threads.tabs.get({ threadId });
        try {
          await sdk.threads.tabs.update({
            threadId,
            expectedRevision: current.revision,
            tabs: edit(current.tabs) as UpdateTabs,
          });
          break;
        } catch (error) {
          // Someone else changed the tabs in between; edit the new list.
          if (attempt >= 1) throw error;
        }
      }
      refresh();
    },
    [sdk, threadId, refresh],
  );

  return {
    tabs: tabs.data?.tabs ?? [],
    loaded: tabs.data !== undefined,
    error: tabs.error,
    change,
  };
}

/** The id bb gives a plugin panel tab, so the thread page sees the same tab. */
export function pluginPanelTabId(
  pluginId: string,
  actionId: string,
  paramsJson: string | null,
): string {
  return `plugin-panel:${encodeURIComponent(`${pluginId}:${actionId}:${paramsJson ?? ""}`)}:none`;
}

export function newTabId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
