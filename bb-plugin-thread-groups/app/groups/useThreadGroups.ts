import { useMemo } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import type {
  PluginSidebarProject,
  PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import {
  ALL_GROUPS_ID,
  createGroupResolver,
  newGroupId,
  withoutGroupAssignments,
  withoutNavigationGroup,
  type GroupResolver,
  type ThreadGroup,
} from "../../shared/groups.js";
import {
  activeGroupIdAtom,
  groupAssignmentsAtom,
  navigationGroupsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import {
  getCollapsedChildActivity,
  type CollapsedChildActivity,
} from "../model/thread-activity.js";
import type { GroupDraft } from "./GroupDialog.js";

export interface ThreadGroupActions {
  create(draft: GroupDraft): string;
  update(id: string, draft: GroupDraft): void;
  remove(id: string): void;
  move(id: string, delta: -1 | 1): void;
  /** Files a project or loose thread key under a group; null clears it. */
  assign(key: string, groupId: string | null): void;
}

export function useThreadGroupActions(): ThreadGroupActions {
  const groups = useAtomValue(threadGroupsAtom);
  const setGroups = useSetAtom(threadGroupsAtom);
  const setAssignments = useSetAtom(groupAssignmentsAtom);
  const setNavigationGroups = useSetAtom(navigationGroupsAtom);
  const activeGroupId = useAtomValue(activeGroupIdAtom);
  const setActiveGroupId = useSetAtom(activeGroupIdAtom);
  return useMemo<ThreadGroupActions>(
    () => ({
      create(draft) {
        const id = newGroupId(
          draft.name,
          new Set(groups.map((group) => group.id)),
        );
        setGroups((current) => [...current, { id, ...draft }]);
        return id;
      },
      update(id, draft) {
        setGroups((current) =>
          current.map((group) => (group.id === id ? { id, ...draft } : group)),
        );
      },
      remove(id) {
        setGroups((current) => current.filter((group) => group.id !== id));
        setAssignments((current) => withoutGroupAssignments(current, id));
        setNavigationGroups((current) => withoutNavigationGroup(current, id));
        if (activeGroupId === id) setActiveGroupId(ALL_GROUPS_ID);
      },
      move(id, delta) {
        setGroups((current) => {
          const from = current.findIndex((group) => group.id === id);
          const to = from + delta;
          if (from < 0 || to < 0 || to >= current.length) return current;
          const next = [...current];
          const [moved] = next.splice(from, 1);
          next.splice(to, 0, moved!);
          return next;
        });
      },
      assign(key, groupId) {
        setAssignments((current) => {
          if ((current[key] ?? null) === groupId) return current;
          const next = { ...current };
          if (groupId === null) delete next[key];
          else next[key] = groupId;
          return next;
        });
      },
    }),
    [
      activeGroupId,
      groups,
      setActiveGroupId,
      setAssignments,
      setGroups,
      setNavigationGroups,
    ],
  );
}

export function useGroupResolver(
  threads: readonly PluginSidebarThread[],
  projects: readonly PluginSidebarProject[],
): GroupResolver {
  const groups = useAtomValue(threadGroupsAtom);
  const assignments = useAtomValue(groupAssignmentsAtom);
  return useMemo(
    () =>
      createGroupResolver(
        threads,
        new Set(
          projects
            .filter((project) => project.isPersonal)
            .map((project) => project.id),
        ),
        assignments,
        new Set(groups.map((group) => group.id)),
      ),
    [assignments, groups, projects, threads],
  );
}

export interface ThreadGroupStats {
  projectCount: number;
  threadCount: number;
  activity: CollapsedChildActivity;
}

/** Counts and rolled-up activity per group id, plus "all". */
export function useThreadGroupStats(
  groups: readonly ThreadGroup[],
  threads: readonly PluginSidebarThread[],
  projects: readonly PluginSidebarProject[],
  resolver: GroupResolver,
): ReadonlyMap<string, ThreadGroupStats> {
  return useMemo(() => {
    const ids = [ALL_GROUPS_ID, ...groups.map((group) => group.id)];
    const threadsByGroup = new Map<string, PluginSidebarThread[]>(
      ids.map((id) => [id, []]),
    );
    const projectCounts = new Map<string, number>(ids.map((id) => [id, 0]));
    for (const thread of threads) {
      if (thread.isHidden || thread.isArchived) continue;
      threadsByGroup.get(ALL_GROUPS_ID)!.push(thread);
      const groupId = resolver.threadGroup(thread);
      if (groupId !== null) threadsByGroup.get(groupId)?.push(thread);
    }
    for (const project of projects) {
      if (project.isPersonal) continue;
      projectCounts.set(ALL_GROUPS_ID, projectCounts.get(ALL_GROUPS_ID)! + 1);
      const groupId = resolver.projectGroup(project.id);
      if (groupId !== null && projectCounts.has(groupId)) {
        projectCounts.set(groupId, projectCounts.get(groupId)! + 1);
      }
    }
    return new Map(
      ids.map((id) => {
        const groupThreads = threadsByGroup.get(id)!;
        return [
          id,
          {
            projectCount: projectCounts.get(id)!,
            threadCount: groupThreads.filter(
              (thread) => thread.parentThreadId === null,
            ).length,
            activity: getCollapsedChildActivity(groupThreads),
          },
        ];
      }),
    );
  }, [groups, projects, resolver, threads]);
}
