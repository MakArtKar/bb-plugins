import { useEffect, useRef } from "react";
import type {
  PluginSidebarProject,
  PluginSidebarThread,
  PluginSidebarThreadsState,
} from "@get-bb/plugin-sdk/app";
import {
  ALL_GROUPS_ID,
  projectAssignmentKey,
  threadAssignmentKey,
  type GroupAssignments,
  type GroupResolver,
} from "../../shared/groups.js";

/** A thread younger than this when it first shows up was just created here. */
const NEW_THREAD_WINDOW_MS = 5 * 60 * 1000;

interface AutoAssignArgs {
  status: PluginSidebarThreadsState["status"];
  threads: readonly PluginSidebarThread[];
  projects: readonly PluginSidebarProject[];
  activeGroupId: string;
  assignments: GroupAssignments;
  ready: boolean;
  onAssign: (additions: GroupAssignments) => void;
}

/**
 * Files projects and loose threads that appear while a group is active under
 * that group, so a new thread does not vanish from the list it was started in.
 */
export function useGroupAutoAssign({
  status,
  threads,
  projects,
  activeGroupId,
  assignments,
  ready,
  onAssign,
}: AutoAssignArgs) {
  const seenThreadIds = useRef<Set<string> | null>(null);
  const seenProjectIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (status !== "ready" || !ready) return;
    if (seenThreadIds.current === null || seenProjectIds.current === null) {
      seenThreadIds.current = new Set(threads.map((thread) => thread.id));
      seenProjectIds.current = new Set(projects.map((project) => project.id));
      return;
    }
    const personalProjectIds = new Set(
      projects.filter((project) => project.isPersonal).map((project) => project.id),
    );
    const additions: GroupAssignments = {};
    const now = Date.now();
    for (const project of projects) {
      if (seenProjectIds.current.has(project.id)) continue;
      seenProjectIds.current.add(project.id);
      const key = projectAssignmentKey(project.id);
      if (
        activeGroupId !== ALL_GROUPS_ID &&
        !project.isPersonal &&
        assignments[key] === undefined
      ) {
        additions[key] = activeGroupId;
      }
    }
    for (const thread of threads) {
      if (seenThreadIds.current.has(thread.id)) continue;
      seenThreadIds.current.add(thread.id);
      const key = threadAssignmentKey(thread.id);
      if (
        activeGroupId !== ALL_GROUPS_ID &&
        thread.parentThreadId === null &&
        personalProjectIds.has(thread.projectId) &&
        assignments[key] === undefined &&
        now - thread.createdAt < NEW_THREAD_WINDOW_MS
      ) {
        additions[key] = activeGroupId;
      }
    }
    if (Object.keys(additions).length > 0) onAssign(additions);
  }, [activeGroupId, assignments, onAssign, projects, ready, status, threads]);
}

interface FollowActiveThreadArgs {
  activeThreadId: string | null;
  threads: readonly PluginSidebarThread[];
  activeGroupId: string;
  resolver: GroupResolver;
  onSwitch: (groupId: string) => void;
}

/**
 * Opening a thread from another group (search, a link, a notification)
 * switches the tiles to that group. Switching tiles by hand keeps the open
 * thread, so only a change of the open thread triggers this.
 */
export function useFollowActiveThread({
  activeThreadId,
  threads,
  activeGroupId,
  resolver,
  onSwitch,
}: FollowActiveThreadArgs) {
  const pendingThreadId = useRef<string | null>(null);
  const lastThreadId = useRef<string | null>(activeThreadId);
  useEffect(() => {
    if (activeThreadId !== lastThreadId.current) {
      lastThreadId.current = activeThreadId;
      pendingThreadId.current = activeThreadId;
    }
    const threadId = pendingThreadId.current;
    if (threadId === null) return;
    const thread = threads.find((candidate) => candidate.id === threadId);
    if (thread === undefined) return;
    pendingThreadId.current = null;
    if (activeGroupId === ALL_GROUPS_ID) return;
    const groupId = resolver.threadGroup(thread);
    if (groupId !== null && groupId !== activeGroupId) onSwitch(groupId);
  }, [activeGroupId, activeThreadId, onSwitch, resolver, threads]);
}
