import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  GROUPS_CHANGED_CHANNEL,
  NO_GROUP_FILTER,
  THREAD_GROUPS_PLUGIN_ID,
  groupFilterFromPreferences,
  groupsRpcContract,
  threadGroupsPreferencesSchema,
  type GroupFilter,
} from "./contract.js";
import { errorMessage } from "../shared/errors.js";

/**
 * Serves the active thread group to the app. thread-groups calls
 * `threadGroupsChanged` after it saves a group change; the app then asks for
 * the filter again.
 */
export function registerGroupFilter(bb: BbPluginApi): void {
  let lastFailure: string | null = null;

  async function groupFilter(): Promise<GroupFilter> {
    try {
      const { preferences } = await bb.sdk.plugins.callRpc({
        pluginId: THREAD_GROUPS_PLUGIN_ID,
        method: "listPreferences",
        input: null,
        outputSchema: threadGroupsPreferencesSchema,
      });
      lastFailure = null;
      return groupFilterFromPreferences(preferences);
    } catch (error) {
      const message = errorMessage(error);
      if (message !== lastFailure) {
        bb.log.warn(
          `cannot read thread groups (${message}); showing every project`,
        );
        lastFailure = message;
      }
      return NO_GROUP_FILTER;
    }
  }

  bb.rpc.register(groupsRpcContract, {
    groupFilter,
    threadGroupsChanged() {
      bb.realtime.publish(GROUPS_CHANGED_CHANNEL, null);
      return { ok: true as const };
    },
  });
}
