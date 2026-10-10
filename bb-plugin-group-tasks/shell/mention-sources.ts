import { useCallback } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { MentionItem, MentionTrigger } from "../editor/extensions.js";
import type { MentionResourceKind } from "../shared/contract.js";
import {
  mentionHref,
  type MentionResource,
} from "../shared/mention-links.js";
import { TASKS_PLUGIN_ID } from "../shared/plugin-id.js";
import { useTasksNavigation } from "./routes.js";

const PLUGIN_SEARCH_TIMEOUT_MS = 2_500;

const RESOURCE_GROUPS: Record<MentionResourceKind, string> = {
  path: "Files",
  skill: "Skills",
  project: "Projects",
  section: "Sections",
};

export interface MentionResourceRow {
  kind: MentionResourceKind;
  title: string;
  subtitle: string | null;
  label: string;
  href: string;
}

export function resourceMentionItem(row: MentionResourceRow): MentionItem {
  return {
    type: "resource",
    id: `${row.kind}:${row.href}`,
    group: RESOURCE_GROUPS[row.kind],
    title: row.title,
    ...(row.subtitle ? { subtitle: row.subtitle } : {}),
    href: row.href,
    label: row.label,
  };
}

interface PluginMentionSearchItem {
  itemId: string;
  title: string;
  subtitle: string | null;
  icon: string | null;
}

interface PluginMentionSearchGroup {
  pluginId: string;
  label: string;
  items: PluginMentionSearchItem[];
}

function isSearchItem(value: unknown): value is PluginMentionSearchItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.itemId === "string" &&
    typeof item.title === "string" &&
    (item.subtitle == null || typeof item.subtitle === "string") &&
    (item.icon == null || typeof item.icon === "string")
  );
}

function isSearchGroup(value: unknown): value is PluginMentionSearchGroup {
  if (typeof value !== "object" || value === null) return false;
  const group = value as Record<string, unknown>;
  return (
    typeof group.pluginId === "string" &&
    typeof group.label === "string" &&
    Array.isArray(group.items) &&
    group.items.every(isSearchItem)
  );
}

/**
 * Items from other plugins' mention providers, through the same endpoint the
 * thread composer uses. This plugin's own tasks are listed natively, so its
 * provider is skipped. Any failure yields no rows.
 */
export async function searchPluginMentions(input: {
  query: string;
  trigger: MentionTrigger;
  bbProjectId: string | null;
}): Promise<MentionItem[]> {
  const query = input.query.trim();
  if (query.length === 0) return [];
  const params = new URLSearchParams({ q: query, trigger: input.trigger });
  if (input.bbProjectId) params.set("projectId", input.bbProjectId);
  try {
    const response = await fetch(
      `/api/v1/plugins/mentions/search?${params.toString()}`,
      { signal: AbortSignal.timeout(PLUGIN_SEARCH_TIMEOUT_MS) },
    );
    if (!response.ok) return [];
    const body = (await response.json()) as { groups?: unknown };
    const groups = Array.isArray(body.groups)
      ? body.groups.filter(isSearchGroup)
      : [];
    return groups
      .filter((group) => group.pluginId !== TASKS_PLUGIN_ID)
      .flatMap((group) =>
        group.items
          .filter((item) => item.title.trim().length > 0)
          .map((item): MentionItem => {
            const href = mentionHref({
              kind: "plugin",
              pluginId: group.pluginId,
              itemId: item.itemId,
              icon: item.icon,
            });
            return {
              type: "resource",
              id: `plugin:${href}`,
              group: group.label,
              title: item.title.trim(),
              ...(item.subtitle ? { subtitle: item.subtitle } : {}),
              href,
              label: item.title.trim(),
            };
          }),
      );
  } catch {
    return [];
  }
}

/** Open task and project pills; other kinds have no destination. */
export function useOpenMention(): (resource: MentionResource) => void {
  const navigate = useBbNavigate();
  const navigation = useTasksNavigation();
  return useCallback(
    (resource: MentionResource) => {
      if (resource.kind === "task") {
        navigation.go({ kind: "task", taskKey: resource.key });
      } else if (resource.kind === "project") {
        navigate.toProject(resource.projectId);
      }
    },
    [navigate, navigation],
  );
}
