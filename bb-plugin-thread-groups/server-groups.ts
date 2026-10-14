import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import {
  ALL_GROUPS_ID,
  GROUP_COLOR_IDS,
  GROUP_ICON_IDS,
  groupTileLabel,
  NAVIGATION_LABEL_MAX_LENGTH,
  newGroupId,
  projectAssignmentKey,
  threadAssignmentKey,
  threadGroupSchema,
  withoutGroupAssignments,
  withoutNavigationGroup,
  type ThreadGroup,
} from "./shared/groups.js";
import type { createPreferenceStore } from "./server.js";

type PreferenceStore = ReturnType<typeof createPreferenceStore>;

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const GROUP_FIELD_OPTIONS = {
  label: {
    type: "string",
    description: "Short text under the tile (default: first word of the name)",
  },
  icon: {
    type: "enum",
    values: GROUP_ICON_IDS,
    description: "Tile icon",
  },
  color: {
    type: "enum",
    values: GROUP_COLOR_IDS,
    description: "Icon color",
  },
} as const;

function parseGroup(value: unknown): ThreadGroup {
  const parsed = threadGroupSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new PluginCliError(
    parsed.error.issues.map((issue) => issue.message).join("; "),
    { code: "invalid_group" },
  );
}

function requireGroup(groups: readonly ThreadGroup[], id: string) {
  const group = groups.find((candidate) => candidate.id === id);
  if (group !== undefined) return group;
  throw new PluginCliError(`Unknown group: ${id}`, {
    code: "unknown_group",
    hint: `Groups: ${groups.map((candidate) => candidate.id).join(", ") || "none"}. Run \`groups list\`.`,
  });
}

/** proj_… and thr_… ids, or explicit project:<id> / thread:<id> keys. */
export function assignmentKeyFor(target: string): string {
  if (/^(project|thread):\S+$/.test(target)) return target;
  if (target.startsWith("proj_")) return projectAssignmentKey(target);
  if (target.startsWith("thr_")) return threadAssignmentKey(target);
  throw new PluginCliError(`Cannot tell whether ${target} is a project or a thread`, {
    code: "invalid_target",
    hint: "Pass a proj_… or thr_… id, or project:<id> / thread:<id>.",
  });
}

function describeGroups(
  groups: readonly ThreadGroup[],
  assignments: Record<string, string>,
  activeGroup: string,
): string {
  if (groups.length === 0) return "No groups. Add one with `groups add <name>`.";
  const lines = groups.map((group) => {
    const members = Object.entries(assignments)
      .filter(([, groupId]) => groupId === group.id)
      .map(([key]) => key);
    const marker = group.id === activeGroup ? "*" : " ";
    return `${marker} ${group.id}\t${group.name} [${groupTileLabel(group)}]\t${group.icon}${
      group.color ? `/${group.color}` : ""
    }\t${members.join(" ") || "-"}`;
  });
  return [
    ...lines,
    activeGroup === ALL_GROUPS_ID ? "* all (no filter)" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function groupCliCommands(store: PreferenceStore) {
  return {
    "groups list": cliCommand({
      summary: "List groups, their members, and the active group",
      options: { json: JSON_OPTION },
      async run(input) {
        const [groups, assignments, activeGroup] = await Promise.all([
          store.read("groups"),
          store.read("groupAssignments"),
          store.read("activeGroup"),
        ]);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ groups, assignments, activeGroup })
            : describeGroups(groups, assignments, activeGroup),
        };
      },
    }),
    "groups add": cliCommand({
      summary: "Create a group; it becomes the last tile",
      positionals: [{ name: "name", description: "Group name", required: true }],
      options: {
        id: { type: "string", description: "Group id (default: from the name)" },
        ...GROUP_FIELD_OPTIONS,
        json: JSON_OPTION,
      },
      async run(input) {
        const groups = await store.read("groups");
        const taken = new Set(groups.map((group) => group.id));
        const id = input.options.id ?? newGroupId(input.positionals.name, taken);
        if (taken.has(id)) {
          throw new PluginCliError(`Group ${id} already exists`, {
            code: "duplicate_group",
          });
        }
        const group = parseGroup({
          id,
          name: input.positionals.name,
          ...(input.options.label ? { label: input.options.label } : {}),
          icon: input.options.icon ?? "folder",
          ...(input.options.color ? { color: input.options.color } : {}),
        });
        await store.write("groups", [...groups, group]);
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify(group) : `Added ${group.id}`,
        };
      },
    }),
    "groups edit": cliCommand({
      summary: "Change a group's name, label, icon, or color",
      positionals: [{ name: "id", description: "Group id", required: true }],
      options: {
        name: { type: "string", description: "New name" },
        ...GROUP_FIELD_OPTIONS,
        json: JSON_OPTION,
      },
      async run(input) {
        const groups = await store.read("groups");
        const current = requireGroup(groups, input.positionals.id);
        const group = parseGroup({
          ...current,
          ...(input.options.name ? { name: input.options.name } : {}),
          ...(input.options.label ? { label: input.options.label } : {}),
          ...(input.options.icon ? { icon: input.options.icon } : {}),
          ...(input.options.color ? { color: input.options.color } : {}),
        });
        await store.write(
          "groups",
          groups.map((candidate) => (candidate.id === group.id ? group : candidate)),
        );
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify(group) : `Updated ${group.id}`,
        };
      },
    }),
    "groups remove": cliCommand({
      summary: "Delete a group; its members become unassigned",
      positionals: [{ name: "id", description: "Group id", required: true }],
      options: { json: JSON_OPTION },
      async run(input) {
        const groups = await store.read("groups");
        const group = requireGroup(groups, input.positionals.id);
        await store.write(
          "groups",
          groups.filter((candidate) => candidate.id !== group.id),
        );
        await store.write(
          "groupAssignments",
          withoutGroupAssignments(await store.read("groupAssignments"), group.id),
        );
        await store.write(
          "navigationGroups",
          withoutNavigationGroup(await store.read("navigationGroups"), group.id),
        );
        if ((await store.read("activeGroup")) === group.id) {
          await store.write("activeGroup", ALL_GROUPS_ID);
        }
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ removed: group.id })
            : `Removed ${group.id}`,
        };
      },
    }),
    "groups assign": cliCommand({
      summary:
        "File projects or loose threads under a group (none clears). Project threads follow their project.",
      positionals: [
        { name: "group", description: "Group id, or none", required: true },
        {
          name: "targets",
          description: "proj_… / thr_… ids (or project:<id> / thread:<id>)",
          required: true,
          variadic: true,
        },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const groupId = input.positionals.group;
        if (groupId !== "none") requireGroup(await store.read("groups"), groupId);
        const targets = input.positionals.targets as unknown as string[];
        const keys = targets.map(assignmentKeyFor);
        const next = { ...(await store.read("groupAssignments")) };
        for (const key of keys) {
          if (groupId === "none") delete next[key];
          else next[key] = groupId;
        }
        await store.write("groupAssignments", next);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ group: groupId, keys })
            : `${keys.join(", ")} → ${groupId}`,
        };
      },
    }),
    "nav list": cliCommand({
      summary:
        "List sidebar navigation items limited to some groups; unlisted items show in every group",
      options: { json: JSON_OPTION },
      async run(input) {
        const navigationGroups = await store.read("navigationGroups");
        const entries = Object.entries(navigationGroups);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify(navigationGroups)
            : entries.length === 0
              ? "Every navigation item shows in every group."
              : entries
                  .map(([itemId, groupIds]) => `${itemId}\t${groupIds.join(",") || "(only All)"}`)
                  .join("\n"),
        };
      },
    }),
    "nav set": cliCommand({
      summary: "Choose the groups a sidebar navigation item shows in",
      positionals: [
        {
          name: "item",
          description: "Item id: <pluginId>/<panelId> (e.g. gpu-monitor/gpus) or __bb__/<item>",
          required: true,
        },
        {
          name: "groups",
          description: "all, none (only under All), or comma-separated group ids",
          required: true,
        },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const { item, groups: raw } = input.positionals;
        const next = { ...(await store.read("navigationGroups")) };
        if (raw === "all") {
          delete next[item];
        } else {
          const ids =
            raw === "none" ? [] : raw.split(",").map((id) => id.trim()).filter(Boolean);
          const known = await store.read("groups");
          for (const id of ids) requireGroup(known, id);
          next[item] = ids;
        }
        await store.write("navigationGroups", next);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ item, groups: next[item] ?? "all" })
            : `${item} → ${next[item]?.join(",") || (next[item] ? "only All" : "all groups")}`,
        };
      },
    }),
    "nav label": cliCommand({
      summary: "Set the short caption under a navigation rail icon",
      positionals: [
        {
          name: "item",
          description:
            "Item id: <pluginId>/<panelId>, __bb__/<item>, or __bb__/home, __bb__/more, __bb__/settings",
          required: true,
        },
        {
          name: "label",
          description: `Caption of at most ${NAVIGATION_LABEL_MAX_LENGTH} characters, or default for the item's own title`,
          required: true,
        },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const { item, label } = input.positionals;
        const next = { ...(await store.read("navigationLabels")) };
        if (label === "default") delete next[item];
        else next[item] = label;
        const saved = await store.write("navigationLabels", next);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ item, label: saved[item] ?? null })
            : `${item} → ${saved[item] ?? "its own title"}`,
        };
      },
    }),
    "groups use": cliCommand({
      summary: "Switch the list to a group, or all",
      positionals: [
        { name: "group", description: "Group id, or all", required: true },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const groupId = input.positionals.group;
        if (groupId !== ALL_GROUPS_ID) {
          requireGroup(await store.read("groups"), groupId);
        }
        await store.write("activeGroup", groupId);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ activeGroup: groupId })
            : `Showing ${groupId}`,
        };
      },
    }),
  };
}
