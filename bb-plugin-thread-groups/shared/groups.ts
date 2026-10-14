import { z } from "zod";

/** Pseudo-group that shows every project and thread. */
export const ALL_GROUPS_ID = "all";

export const GROUP_ICON_IDS = [
  "flask",
  "brain",
  "file-text",
  "book",
  "graduation-cap",
  "briefcase",
  "sun",
  "calendar",
  "house",
  "heart",
  "wrench",
  "code",
  "terminal",
  "bot",
  "rocket",
  "lightbulb",
  "star",
  "globe",
  "users",
  "mail",
  "wallet",
  "cart",
  "plane",
  "dumbbell",
  "music",
  "camera",
  "palette",
  "gamepad",
  "leaf",
  "coffee",
  "folder",
  "layers",
] as const;
export type GroupIconId = (typeof GROUP_ICON_IDS)[number];

export const GROUP_COLOR_IDS = [
  "gray",
  "blue",
  "sky",
  "teal",
  "green",
  "lime",
  "amber",
  "orange",
  "red",
  "pink",
  "violet",
  "indigo",
] as const;
export type GroupColorId = (typeof GROUP_COLOR_IDS)[number];

export const GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const GROUP_NAME_MAX_LENGTH = 64;
export const GROUP_LABEL_MAX_LENGTH = 12;
const GROUP_LIMIT = 50;
const ASSIGNMENT_LIMIT = 10_000;

export const groupIdSchema = z
  .string()
  .regex(GROUP_ID_PATTERN, "Use lowercase letters, digits, - or _")
  .refine((id) => id !== ALL_GROUPS_ID, `"${ALL_GROUPS_ID}" is reserved`);

export const threadGroupSchema = z
  .object({
    id: groupIdSchema,
    name: z.string().trim().min(1).max(GROUP_NAME_MAX_LENGTH),
    /** Short text under the tile; the name is used when omitted. */
    label: z.string().trim().min(1).max(GROUP_LABEL_MAX_LENGTH).optional(),
    icon: z.enum(GROUP_ICON_IDS),
    color: z.enum(GROUP_COLOR_IDS).optional(),
  })
  .strict();
export type ThreadGroup = z.infer<typeof threadGroupSchema>;

export const threadGroupsSchema = z
  .array(threadGroupSchema)
  .max(GROUP_LIMIT)
  .refine(
    (groups) => new Set(groups.map((group) => group.id)).size === groups.length,
    "Group ids must be unique",
  );

/**
 * Keys are `project:<projectId>` for projects and `thread:<threadId>` for
 * threads outside any project; values are group ids. Threads inside a project
 * follow the project, and child threads follow their root thread.
 */
export const groupAssignmentsSchema = z
  .record(z.string().regex(/^(project|thread):\S+$/), groupIdSchema)
  .refine(
    (value) => Object.keys(value).length <= ASSIGNMENT_LIMIT,
    `At most ${ASSIGNMENT_LIMIT} assignments`,
  );
export type GroupAssignments = z.infer<typeof groupAssignmentsSchema>;

export const activeGroupSchema = z.union([
  z.literal(ALL_GROUPS_ID),
  groupIdSchema,
]);

export function projectAssignmentKey(projectId: string): string {
  return `project:${projectId}`;
}

export function threadAssignmentKey(threadId: string): string {
  return `thread:${threadId}`;
}

/** Short text for a tile: the explicit label, else the name's first word. */
export function groupTileLabel(group: Pick<ThreadGroup, "name" | "label">) {
  if (group.label) return group.label;
  const firstWord = group.name.trim().split(/\s+/)[0] ?? group.name;
  return firstWord.length <= GROUP_LABEL_MAX_LENGTH
    ? firstWord
    : `${firstWord.slice(0, GROUP_LABEL_MAX_LENGTH - 1)}…`;
}

export function newGroupId(name: string, taken: ReadonlySet<string>): string {
  const slug =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "group";
  const base = slug === ALL_GROUPS_ID ? "all-group" : slug;
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Drops assignments whose group no longer exists. */
export function withoutGroupAssignments(
  assignments: GroupAssignments,
  groupId: string,
): GroupAssignments {
  return Object.fromEntries(
    Object.entries(assignments).filter(([, value]) => value !== groupId),
  );
}

export interface GroupFilterThread {
  id: string;
  projectId: string;
  parentThreadId: string | null;
}

export interface GroupFilterProject {
  id: string;
  isPersonal: boolean;
}

export interface GroupResolver {
  /** The group a thread belongs to, or null when it has none. */
  threadGroup(thread: GroupFilterThread): string | null;
  /** The group a project belongs to, or null when it has none. */
  projectGroup(projectId: string): string | null;
}

export function createGroupResolver(
  threads: readonly GroupFilterThread[],
  personalProjectIds: ReadonlySet<string>,
  assignments: GroupAssignments,
  groupIds: ReadonlySet<string>,
): GroupResolver {
  const threadsById = new Map(threads.map((thread) => [thread.id, thread]));
  const known = (groupId: string | undefined) =>
    groupId !== undefined && groupIds.has(groupId) ? groupId : null;
  const projectGroup = (projectId: string) =>
    known(assignments[projectAssignmentKey(projectId)]);
  const rootOf = (thread: GroupFilterThread) => {
    let current = thread;
    const visited = new Set<string>([current.id]);
    while (current.parentThreadId !== null) {
      const parent = threadsById.get(current.parentThreadId);
      if (parent === undefined || visited.has(parent.id)) break;
      visited.add(parent.id);
      current = parent;
    }
    return current;
  };
  return {
    projectGroup,
    threadGroup(thread) {
      const root = rootOf(thread);
      if (personalProjectIds.has(root.projectId)) {
        return known(assignments[threadAssignmentKey(root.id)]);
      }
      return projectGroup(root.projectId);
    },
  };
}

/**
 * Keeps what belongs to the active group plus everything without a group, so
 * nothing new disappears before it is filed. The personal project always
 * stays: it holds the loose threads, which are filtered one by one.
 */
export function filterByGroup<
  Thread extends GroupFilterThread,
  Project extends GroupFilterProject,
>(
  threads: readonly Thread[],
  projects: readonly Project[],
  activeGroupId: string,
  resolver: GroupResolver,
): { threads: readonly Thread[]; projects: readonly Project[] } {
  if (activeGroupId === ALL_GROUPS_ID) return { threads, projects };
  const visible = (groupId: string | null) =>
    groupId === null || groupId === activeGroupId;
  return {
    threads: threads.filter((thread) => visible(resolver.threadGroup(thread))),
    projects: projects.filter(
      (project) => project.isPersonal || visible(resolver.projectGroup(project.id)),
    ),
  };
}

/**
 * Sidebar navigation item id (`<pluginId>/<panelId>` or `__bb__/<item>`) →
 * the groups it shows in. An absent item shows in every group; an empty list
 * shows it only under All.
 */
export const navigationGroupsSchema = z
  .record(
    z.string().min(1).max(1_024),
    z
      .array(groupIdSchema)
      .max(GROUP_LIMIT)
      .transform((ids) => [...new Set(ids)]),
  )
  .refine(
    (value) => Object.keys(value).length <= ASSIGNMENT_LIMIT,
    `At most ${ASSIGNMENT_LIMIT} navigation items`,
  );
export type NavigationGroups = z.infer<typeof navigationGroupsSchema>;

/** Longest caption under a navigation rail icon. */
export const NAVIGATION_LABEL_MAX_LENGTH = 12;

/**
 * Navigation rail item id → the short caption shown under its icon. Items
 * without one show their own title.
 */
export const navigationLabelsSchema = z
  .record(
    z.string().min(1).max(1_024),
    z.string().trim().min(1).max(NAVIGATION_LABEL_MAX_LENGTH),
  )
  .refine(
    (value) => Object.keys(value).length <= ASSIGNMENT_LIMIT,
    `At most ${ASSIGNMENT_LIMIT} navigation items`,
  );
export type NavigationLabels = z.infer<typeof navigationLabelsSchema>;

export function isNavigationItemInGroup(
  navigationGroups: NavigationGroups,
  itemId: string,
  activeGroupId: string,
): boolean {
  if (activeGroupId === ALL_GROUPS_ID) return true;
  const groupIds = navigationGroups[itemId];
  return groupIds === undefined || groupIds.includes(activeGroupId);
}

export function showNavigationItemInAllGroups(
  navigationGroups: NavigationGroups,
  itemId: string,
): NavigationGroups {
  if (navigationGroups[itemId] === undefined) return navigationGroups;
  const next = { ...navigationGroups };
  delete next[itemId];
  return next;
}

/**
 * The "All groups" checkbox: from every group it clears them all, so the item
 * shows only under All; from any other selection it selects every group.
 */
export function toggleNavigationItemAllGroups(
  navigationGroups: NavigationGroups,
  itemId: string,
): NavigationGroups {
  if (navigationGroups[itemId] !== undefined) {
    return showNavigationItemInAllGroups(navigationGroups, itemId);
  }
  return { ...navigationGroups, [itemId]: [] };
}

/**
 * Adds or removes one group. A list that covers every group collapses back to
 * "all groups", so groups created later include the item too.
 */
export function toggleNavigationItemGroup(
  navigationGroups: NavigationGroups,
  itemId: string,
  groupId: string,
  allGroupIds: readonly string[],
): NavigationGroups {
  const current = navigationGroups[itemId] ?? allGroupIds;
  const selected = new Set(current.filter((id) => allGroupIds.includes(id)));
  if (selected.has(groupId)) selected.delete(groupId);
  else selected.add(groupId);
  if (allGroupIds.every((id) => selected.has(id))) {
    return showNavigationItemInAllGroups(navigationGroups, itemId);
  }
  return {
    ...navigationGroups,
    [itemId]: allGroupIds.filter((id) => selected.has(id)),
  };
}

/** Drops a deleted group; an item left without groups shows everywhere again. */
export function withoutNavigationGroup(
  navigationGroups: NavigationGroups,
  groupId: string,
): NavigationGroups {
  const next: NavigationGroups = {};
  for (const [itemId, groupIds] of Object.entries(navigationGroups)) {
    if (!groupIds.includes(groupId)) {
      next[itemId] = groupIds;
      continue;
    }
    const remaining = groupIds.filter((id) => id !== groupId);
    if (remaining.length > 0) next[itemId] = remaining;
  }
  return next;
}
