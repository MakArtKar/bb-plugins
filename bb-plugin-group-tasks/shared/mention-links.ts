/**
 * Mention links in task markdown. The editor stores every @-mention as a
 * markdown link with a `bb…://` scheme, for example `[PROD-1](bbtask://PROD-1)`
 * or `[Fix login](bbthread://thr_abc)`. These helpers parse those links and
 * turn them into bb's native prompt mentions (for threads the plugin starts or
 * steers) or into agent-readable tokens (for CLI output and mention context).
 */

export type CommandOrigin = "builtin" | "project" | "user";

export type MentionResource =
  | { kind: "task"; key: string }
  | { kind: "thread"; threadId: string }
  | { kind: "project"; projectId: string }
  | { kind: "section"; sectionId: string }
  | { kind: "path"; path: string; entryKind: "directory" | "file" }
  | {
      kind: "skill";
      name: string;
      source: "command" | "skill";
      origin: CommandOrigin;
      argumentHint: string | null;
    }
  | { kind: "plugin"; pluginId: string; itemId: string; icon: string | null };

export type MentionKind = MentionResource["kind"];

const SCHEMES = {
  task: "bbtask://",
  thread: "bbthread://",
  project: "bbproject://",
  section: "bbsection://",
  file: "bbfile://",
  directory: "bbdir://",
  skill: "bbskill://",
  plugin: "bbplugin://",
} as const;

/** Every scheme prefix a mention link can start with. */
export const MENTION_LINK_SCHEMES: readonly string[] = Object.values(SCHEMES);

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** encodeURIComponent plus the characters it keeps that end or break a markdown link. */
function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePath(path: string): string {
  return path.split("/").map(encode).join("/");
}

function splitQuery(rest: string): [string, URLSearchParams] {
  const index = rest.indexOf("?");
  if (index === -1) return [rest, new URLSearchParams()];
  return [rest.slice(0, index), new URLSearchParams(rest.slice(index + 1))];
}

function commandOrigin(value: string | null): CommandOrigin {
  return value === "builtin" || value === "project" ? value : "user";
}

export function mentionHref(resource: MentionResource): string {
  switch (resource.kind) {
    case "task":
      return `${SCHEMES.task}${resource.key}`;
    case "thread":
      return `${SCHEMES.thread}${resource.threadId}`;
    case "project":
      return `${SCHEMES.project}${resource.projectId}`;
    case "section":
      return `${SCHEMES.section}${resource.sectionId}`;
    case "path":
      return `${resource.entryKind === "directory" ? SCHEMES.directory : SCHEMES.file}${encodePath(resource.path)}`;
    case "skill": {
      const params = new URLSearchParams({
        source: resource.source,
        origin: resource.origin,
      });
      if (resource.argumentHint) params.set("hint", resource.argumentHint);
      return `${SCHEMES.skill}${encode(resource.name)}?${params.toString()}`;
    }
    case "plugin": {
      const base = `${SCHEMES.plugin}${encode(resource.pluginId)}/${encode(resource.itemId)}`;
      return resource.icon
        ? `${base}?${new URLSearchParams({ icon: resource.icon }).toString()}`
        : base;
    }
  }
}

export function parseMentionHref(href: string): MentionResource | null {
  const scheme = MENTION_LINK_SCHEMES.find((prefix) => href.startsWith(prefix));
  if (!scheme) return null;
  const [body, params] = splitQuery(href.slice(scheme.length));
  if (body.length === 0) return null;
  switch (scheme) {
    case SCHEMES.task:
      return { kind: "task", key: decode(body) };
    case SCHEMES.thread:
      return { kind: "thread", threadId: decode(body) };
    case SCHEMES.project:
      return { kind: "project", projectId: decode(body) };
    case SCHEMES.section:
      return { kind: "section", sectionId: decode(body) };
    case SCHEMES.file:
    case SCHEMES.directory:
      return {
        kind: "path",
        path: body.split("/").map(decode).join("/"),
        entryKind: scheme === SCHEMES.directory ? "directory" : "file",
      };
    case SCHEMES.skill:
      return {
        kind: "skill",
        name: decode(body),
        source: params.get("source") === "command" ? "command" : "skill",
        origin: commandOrigin(params.get("origin")),
        argumentHint: params.get("hint"),
      };
    case SCHEMES.plugin: {
      const slash = body.indexOf("/");
      if (slash <= 0 || slash === body.length - 1) return null;
      return {
        kind: "plugin",
        pluginId: decode(body.slice(0, slash)),
        itemId: decode(body.slice(slash + 1)),
        icon: params.get("icon"),
      };
    }
    default:
      return null;
  }
}

/** Escape a pill label for use as markdown link text. */
export function escapeMentionLabel(label: string): string {
  return label.replace(/[\\[\]]/g, (char) => `\\${char}`);
}

function unescapeMentionLabel(label: string): string {
  return label.replace(/\\([\s\S])/g, "$1");
}

export interface MentionLink {
  /** Offset of the opening `[` in the markdown. */
  start: number;
  /** Offset just past the closing `)`. */
  end: number;
  label: string;
  resource: MentionResource;
}

const MENTION_LINK_PATTERN =
  /\[((?:\\[\s\S]|[^\\\]\n])*)\]\((bb(?:task|thread|project|section|file|dir|skill|plugin):\/\/[^()\s]*)\)/g;

export function findMentionLinks(markdown: string): MentionLink[] {
  const links: MentionLink[] = [];
  for (const match of markdown.matchAll(MENTION_LINK_PATTERN)) {
    const resource = parseMentionHref(match[2] ?? "");
    if (!resource) continue;
    links.push({
      start: match.index,
      end: match.index + match[0].length,
      label: unescapeMentionLabel(match[1] ?? ""),
      resource,
    });
  }
  return links;
}

function pathToken(path: string, entryKind: "directory" | "file"): string {
  return `@${path}${entryKind === "directory" && !path.endsWith("/") ? "/" : ""}`;
}

/** How a mention reads in plain text for agents: bb's own mention tokens. */
export function agentMentionText(
  resource: MentionResource,
  label: string,
): string {
  switch (resource.kind) {
    case "task":
      return resource.key;
    case "thread":
      return `@thread:${resource.threadId}`;
    case "project":
      return `@project:${resource.projectId}`;
    case "section":
      return `@section:${resource.sectionId}`;
    case "path":
      return pathToken(resource.path, resource.entryKind);
    case "skill":
      return `$${resource.name}`;
    case "plugin":
      return `@${label || resource.itemId}`;
  }
}

/** Replace mention links with agent-readable tokens. */
export function markdownToAgentText(markdown: string): string {
  let text = "";
  let cursor = 0;
  for (const link of findMentionLinks(markdown)) {
    text += markdown.slice(cursor, link.start);
    text += agentMentionText(link.resource, link.label);
    cursor = link.end;
  }
  return text + markdown.slice(cursor);
}

/** Structural copy of bb's prompt mention resource (`PromptInput` text mentions). */
export type PromptMentionResource =
  | { kind: "thread"; label: string; threadId: string }
  | { kind: "project"; label: string; projectId: string }
  | { kind: "section"; label: string; sectionId: string }
  | {
      kind: "path";
      label: string;
      path: string;
      source: "workspace";
      entryKind: "directory" | "file";
    }
  | {
      kind: "command";
      label: string;
      trigger: "$";
      name: string;
      source: "command" | "skill";
      origin: CommandOrigin;
      argumentHint: string | null;
    }
  | {
      kind: "plugin";
      label: string;
      pluginId: string;
      itemId: string;
      icon?: string | null;
    };

export interface PromptTextMention {
  start: number;
  end: number;
  resource: PromptMentionResource;
}

export interface PromptText {
  text: string;
  mentions: PromptTextMention[];
}

export interface PromptTextOptions {
  /** The plugin id that owns the `task` mention provider. */
  tasksPluginId: string;
  /** Look up a task id by key; null leaves the key as plain text. */
  resolveTaskId(key: string): string | null;
  /** Task keys to keep as plain text, such as the task being delegated. */
  plainTaskKeys?: readonly string[];
  /**
   * Plugin mentions make bb resolve their context at send time. Set false to
   * keep them as plain text, for example after a plugin failed to resolve.
   */
  includePluginMentions?: boolean;
}

function promptMention(
  link: MentionLink,
  options: PromptTextOptions,
): { text: string; resource: PromptMentionResource | null } {
  const { resource, label } = link;
  const includePlugins = options.includePluginMentions ?? true;
  switch (resource.kind) {
    case "task": {
      const taskId =
        includePlugins && !options.plainTaskKeys?.includes(resource.key)
          ? options.resolveTaskId(resource.key)
          : null;
      if (taskId === null) return { text: resource.key, resource: null };
      return {
        text: `@${resource.key}`,
        resource: {
          kind: "plugin",
          label: resource.key,
          pluginId: options.tasksPluginId,
          itemId: `task:${taskId}`,
        },
      };
    }
    case "thread":
      return {
        text: agentMentionText(resource, label),
        resource: {
          kind: "thread",
          label: label || resource.threadId,
          threadId: resource.threadId,
        },
      };
    case "project":
      return {
        text: agentMentionText(resource, label),
        resource: {
          kind: "project",
          label: label || resource.projectId,
          projectId: resource.projectId,
        },
      };
    case "section":
      return {
        text: agentMentionText(resource, label),
        resource: {
          kind: "section",
          label: label || resource.sectionId,
          sectionId: resource.sectionId,
        },
      };
    case "path":
      return {
        text: agentMentionText(resource, label),
        resource: {
          kind: "path",
          label: label || resource.path,
          path: resource.path,
          source: "workspace",
          entryKind: resource.entryKind,
        },
      };
    case "skill":
      return {
        text: agentMentionText(resource, label),
        resource: {
          kind: "command",
          label: resource.name,
          trigger: "$",
          name: resource.name,
          source: resource.source,
          origin: resource.origin,
          argumentHint: resource.argumentHint,
        },
      };
    case "plugin": {
      const text = agentMentionText(resource, label);
      if (!includePlugins) return { text, resource: null };
      return {
        text,
        resource: {
          kind: "plugin",
          label: label || resource.itemId,
          pluginId: resource.pluginId,
          itemId: resource.itemId,
          ...(resource.icon ? { icon: resource.icon } : {}),
        },
      };
    }
  }
}

/**
 * Turn task markdown into a prompt text with bb mentions: each mention link
 * becomes bb's serialized token (`@thread:thr_…`, `@path`, `$skill`, …) and a
 * mention range over that token, as the thread composer would send it.
 */
export function markdownToPromptText(
  markdown: string,
  options: PromptTextOptions,
): PromptText {
  let text = "";
  let cursor = 0;
  const mentions: PromptTextMention[] = [];
  for (const link of findMentionLinks(markdown)) {
    text += markdown.slice(cursor, link.start);
    const converted = promptMention(link, options);
    if (converted.resource) {
      mentions.push({
        start: text.length,
        end: text.length + converted.text.length,
        resource: converted.resource,
      });
    }
    text += converted.text;
    cursor = link.end;
  }
  return { text: text + markdown.slice(cursor), mentions };
}
