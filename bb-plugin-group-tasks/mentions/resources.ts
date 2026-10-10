import type { BbPluginApi } from "@get-bb/plugin-sdk";

import type { TasksApiStore } from "../api";
import type { MentionResourceKind } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { mentionHref } from "../shared/mention-links";

const RESULTS_PER_KIND = 6;
const LIST_CACHE_MS = 30_000;

export interface MentionResourceItem {
  kind: MentionResourceKind;
  title: string;
  subtitle: string | null;
  label: string;
  href: string;
}

export interface MentionResourceQuery {
  query: string;
  bbProjectId: string | null;
  kinds: readonly MentionResourceKind[];
}

/** Rank prefix matches above substring matches; drop the rest. */
function rankByName<T>(
  items: readonly T[],
  name: (item: T) => string,
  query: string,
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return [...items];
  const prefix: T[] = [];
  const substring: T[] = [];
  for (const item of items) {
    const haystack = name(item).toLocaleLowerCase();
    if (haystack.startsWith(needle)) prefix.push(item);
    else if (haystack.includes(needle)) substring.push(item);
  }
  return [...prefix, ...substring];
}

type Sdk = BbPluginApi["sdk"];
type ProjectList = Awaited<ReturnType<Sdk["projects"]["list"]>>;
type SectionList = Awaited<ReturnType<Sdk["threadSections"]["list"]>>;
type CommandList = Awaited<ReturnType<Sdk["projects"]["commands"]>>;

class TimedCache<T> {
  private readonly entries = new Map<string, { at: number; value: Promise<T> }>();

  get(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached && now - cached.at < LIST_CACHE_MS) return cached.value;
    const value = load();
    this.entries.set(key, { at: now, value });
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    return value;
  }
}

export function createMentionResourceSearch(
  bb: BbPluginApi,
  store: TasksApiStore,
) {
  const projects = new TimedCache<ProjectList>();
  const sections = new TimedCache<SectionList>();
  const commands = new TimedCache<CommandList["commands"]>();
  const providers = new TimedCache<string[]>();

  const listProjects = () =>
    projects.get("all", () => bb.sdk.projects.list({ includePersonal: true }));

  async function searchProjects(query: string): Promise<MentionResourceItem[]> {
    const list = await listProjects();
    return rankByName(list, (project) => project.name, query)
      .slice(0, RESULTS_PER_KIND)
      .map((project) => ({
        kind: "project",
        title: project.name,
        subtitle: project.kind === "personal" ? "Personal" : null,
        label: project.name,
        href: mentionHref({ kind: "project", projectId: project.id }),
      }));
  }

  async function searchSections(query: string): Promise<MentionResourceItem[]> {
    const list = await sections.get("all", () => bb.sdk.threadSections.list());
    return rankByName(list, (section) => section.name, query)
      .slice(0, RESULTS_PER_KIND)
      .map((section) => ({
        kind: "section",
        title: section.name,
        subtitle: null,
        label: section.name,
        href: mentionHref({ kind: "section", sectionId: section.id }),
      }));
  }

  async function searchPaths(
    query: string,
    bbProjectId: string | null,
  ): Promise<MentionResourceItem[]> {
    if (bbProjectId === null || query.trim().length === 0) return [];
    const result = await bb.sdk.projects.paths({
      projectId: bbProjectId,
      query: query.trim(),
      includeDirectories: "true",
      includeFiles: "true",
      limit: String(RESULTS_PER_KIND),
    });
    return result.paths.map((entry) => ({
      kind: "path",
      title: entry.kind === "directory" ? `${entry.name}/` : entry.name,
      subtitle: entry.path,
      label: entry.name,
      href: mentionHref({
        kind: "path",
        path: entry.path,
        entryKind: entry.kind,
      }),
    }));
  }

  /** Providers whose skills to offer: the presets' providers, else the first available one. */
  function skillProviders(): Promise<string[]> {
    const fromPresets = [
      ...new Set(store.tasks.listPresets().map((preset) => preset.providerId)),
    ];
    if (fromPresets.length > 0) return Promise.resolve(fromPresets);
    return providers.get("available", async () => {
      const list = await bb.sdk.providers.list();
      const first = list.find((provider) => provider.available);
      return first ? [first.id] : [];
    });
  }

  async function searchSkills(
    query: string,
    bbProjectId: string | null,
  ): Promise<MentionResourceItem[]> {
    const projectId =
      bbProjectId ??
      (await listProjects()).find((project) => project.kind === "personal")
        ?.id;
    if (!projectId) return [];
    const lists = await Promise.all(
      (await skillProviders()).map((provider) =>
        commands
          .get(`${projectId}:${provider}`, async () => {
            const result = await bb.sdk.projects.commands({
              projectId,
              provider,
            });
            return result.commands;
          })
          .catch(() => []),
      ),
    );
    const byName = new Map<string, CommandList["commands"][number]>();
    for (const command of lists.flat()) {
      if (command.origin === "builtin") continue;
      if (!byName.has(command.name)) byName.set(command.name, command);
    }
    return rankByName([...byName.values()], (command) => command.name, query)
      .slice(0, query.trim().length === 0 ? RESULTS_PER_KIND * 2 : RESULTS_PER_KIND)
      .map((command) => ({
        kind: "skill",
        title: command.name,
        subtitle: command.description,
        label: command.name,
        href: mentionHref({
          kind: "skill",
          name: command.name,
          source: command.source,
          origin: command.origin,
          argumentHint: command.argumentHint,
        }),
      }));
  }

  const sources: Record<
    MentionResourceKind,
    (query: string, bbProjectId: string | null) => Promise<MentionResourceItem[]>
  > = {
    project: searchProjects,
    section: searchSections,
    path: searchPaths,
    skill: searchSkills,
  };

  /** Search every requested kind; a failing source contributes no rows. */
  return async function searchMentionResources(
    input: MentionResourceQuery,
  ): Promise<MentionResourceItem[]> {
    const results = await Promise.all(
      input.kinds.map((kind) =>
        sources[kind](input.query, input.bbProjectId).catch((error: unknown) => {
          bb.log.debug(
            `mention search for ${kind} failed: ${errorMessage(error)}`,
          );
          return [];
        }),
      ),
    );
    return results.flat();
  };
}
