import { useMemo } from "react";
import { useAtomValue } from "jotai";
import { Layers } from "lucide-react";
import {
  experimental_THREAD_ACTION_GROUPS,
  experimental_useSidebarThreads,
  type ExperimentalIconRegistration,
  type PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk/app";
import {
  groupAssignmentsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import { usePreferencesSync } from "../preferences/PreferencesSync.js";
import {
  threadAssignmentKey,
  type GroupAssignments,
  type ThreadGroup,
} from "../../shared/groups.js";
import { useThreadGroupActions } from "./useThreadGroups.js";

const LABEL = "Move to group";
const ICON = "thread-groups/move-to-group";
const NO_GROUP_CHOICE_ID = "__none__";

export const moveToGroupIcon: ExperimentalIconRegistration = {
  name: ICON,
  component: ({ className }) => (
    <Layers aria-hidden="true" strokeWidth={1.5} className={className} />
  ),
};

interface MoveToGroupData {
  groups: readonly ThreadGroup[];
  assignments: GroupAssignments;
  personalProjectIds: ReadonlySet<string>;
  assign(key: string, groupId: string | null): void;
}

function useMoveToGroupData(): MoveToGroupData {
  usePreferencesSync();
  const groups = useAtomValue(threadGroupsAtom);
  const assignments = useAtomValue(groupAssignmentsAtom);
  const { assign } = useThreadGroupActions();
  const { projects } = experimental_useSidebarThreads();
  const personalKey = projects
    .filter((project) => project.isPersonal)
    .map((project) => project.id)
    .join("\n");
  const personalProjectIds = useMemo(
    () => new Set(personalKey === "" ? [] : personalKey.split("\n")),
    [personalKey],
  );
  return useMemo(
    () => ({ groups, assignments, personalProjectIds, assign }),
    [assign, assignments, groups, personalProjectIds],
  );
}

/**
 * Files a root thread outside any project under a group. Threads in a
 * project follow the project, so the action shows only for loose threads.
 */
export const moveToGroupThreadAction: PluginThreadActionRegistration<MoveToGroupData> =
  {
    id: "moveToGroup",
    title: LABEL,
    icon: ICON,
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 51,
    useData: useMoveToGroupData,
    item: ({ thread, data }) => {
      if (
        data.groups.length === 0 ||
        thread.parentThreadId !== null ||
        thread.archivedAt !== null ||
        !data.personalProjectIds.has(thread.projectId)
      ) {
        return null;
      }
      const key = threadAssignmentKey(thread.id);
      const stored = data.assignments[key];
      const current =
        data.groups.find((group) => group.id === stored) ?? null;
      return {
        label: LABEL,
        detail: current?.name,
        icon: ICON,
        choices: {
          items: [
            ...data.groups.map((group) => ({
              id: group.id,
              label: group.name,
              selected: group.id === current?.id,
              disabled: group.id === current?.id,
            })),
            {
              id: NO_GROUP_CHOICE_ID,
              label: "No group",
              icon: "CircleX",
              selected: current === null,
              disabled: current === null,
            },
          ],
        },
        run: ({ value }) => {
          if (value === undefined) return;
          data.assign(key, value === NO_GROUP_CHOICE_ID ? null : value);
        },
      };
    },
  };
