import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The plugin that owns the group tiles and project-to-group assignments. */
export const THREAD_GROUPS_PLUGIN_ID = "thread-groups";
/** thread-groups' value of `activeGroup` when no group filters the sidebar. */
export const ALL_GROUPS_ID = "all";
/** Published to this plugin's app when thread-groups reports a change. */
export const GROUPS_CHANGED_CHANNEL = "groups:changed";

export const groupFilterSchema = z
  .object({
    /** The active group, or null when no group filters the list. */
    activeGroup: z.object({ id: z.string(), name: z.string() }).strict().nullable(),
    /** bb projects (proj_…) assigned to a group other than the active one. */
    hiddenBbProjectIds: z.array(z.string()),
  })
  .strict();
export type GroupFilter = z.infer<typeof groupFilterSchema>;

export const NO_GROUP_FILTER: GroupFilter = {
  activeGroup: null,
  hiddenBbProjectIds: [],
};

export const groupsRpcContract = defineRpcContract({
  groupFilter: { input: z.null(), output: groupFilterSchema },
  threadGroupsChanged: {
    input: z.null(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
});
export type GroupsRpcContract = typeof groupsRpcContract;

/** The part of thread-groups' `listPreferences` result this plugin reads. */
export const threadGroupsPreferencesSchema = z.object({
  preferences: z.object({
    activeGroup: z.string(),
    groups: z.array(z.object({ id: z.string(), name: z.string() })),
    groupAssignments: z.record(z.string(), z.string()),
  }),
});
export type ThreadGroupsPreferences = z.infer<
  typeof threadGroupsPreferencesSchema
>["preferences"];

const PROJECT_KEY_PREFIX = "project:";

/**
 * Mirrors thread-groups' sidebar rule: keep what belongs to the active group
 * plus everything without a group. Only bb projects filed under another
 * existing group are hidden.
 */
export function groupFilterFromPreferences(
  preferences: ThreadGroupsPreferences,
): GroupFilter {
  if (preferences.activeGroup === ALL_GROUPS_ID) return NO_GROUP_FILTER;
  const active = preferences.groups.find(
    (group) => group.id === preferences.activeGroup,
  );
  if (active === undefined) return NO_GROUP_FILTER;
  const groupIds = new Set(preferences.groups.map((group) => group.id));
  const hiddenBbProjectIds = Object.entries(preferences.groupAssignments)
    .filter(
      ([key, groupId]) =>
        key.startsWith(PROJECT_KEY_PREFIX) &&
        groupIds.has(groupId) &&
        groupId !== active.id,
    )
    .map(([key]) => key.slice(PROJECT_KEY_PREFIX.length))
    .sort();
  return { activeGroup: { id: active.id, name: active.name }, hiddenBbProjectIds };
}

/** A tracker project without a linked bb project shows in every group. */
export function isTrackerProjectVisible(
  project: { linkedBbProjectId: string | null },
  hiddenBbProjectIds: ReadonlySet<string>,
): boolean {
  return (
    project.linkedBbProjectId === null ||
    !hiddenBbProjectIds.has(project.linkedBbProjectId)
  );
}
