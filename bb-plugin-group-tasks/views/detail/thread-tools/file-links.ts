import type { MouseEvent as ReactMouseEvent } from "react";
import type { ExperimentalFileOpenOptions } from "@get-bb/plugin-sdk/app";

// A ThreadChat embedded in a plugin page gets no local-file link handler
// from bb (only the thread page has one), so bb opens file links as URLs in
// the browser. The task page intercepts them and opens bb's file preview in
// the page's right panel (cmd+J) instead.

export interface FileLinkWorkspace {
  environmentId: string;
  hostId: string;
  root: string | null;
}

type LineRange = { start: number; end: number } | null;

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
// Editor deep links bb itself recognises: vscode://file/<path>:<line>.
const EDITOR_SCHEMES = new Set([
  "vscode",
  "vscode-insiders",
  "cursor",
  "windsurf",
  "devin",
]);

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function lineNumber(value: string | undefined): number | null {
  if (!value || !/^[0-9]+$/u.test(value)) return null;
  const line = Number(value);
  return Number.isSafeInteger(line) && line > 0 ? line : null;
}

function range(start?: string, end?: string): LineRange {
  const from = lineNumber(start);
  if (from === null) return null;
  const to = end === undefined ? from : lineNumber(end);
  return to === null ? null : { start: from, end: Math.max(from, to) };
}

// Splits `path#L3-L9`, `path#L3`, `path:3-9`, `path:3:7`, or `path:3`.
export function splitLocation(value: string): { path: string; lines: LineRange } {
  let match = value.match(/#L([0-9]+)(?:C[0-9]+)?(?:-L?([0-9]+)(?:C[0-9]+)?)?$/u);
  if (match) {
    return { path: value.slice(0, match.index), lines: range(match[1], match[2]) };
  }
  match = value.match(/:([0-9]+)-([0-9]+)$/u);
  if (match) {
    return { path: value.slice(0, match.index), lines: range(match[1], match[2]) };
  }
  match = value.match(/:([0-9]+)(?::[0-9]+)?$/u);
  if (match) {
    return { path: value.slice(0, match.index), lines: range(match[1]) };
  }
  return { path: value, lines: null };
}

// A file name with an extension, or a folder written with a trailing slash.
// Other bare paths may be app routes, so they count only inside the
// workspace (see fileLinkTarget).
function looksLikeFile(path: string): boolean {
  if (path.endsWith("/")) return true;
  const name = path.split("/").pop() ?? "";
  return name.includes(".");
}

function normalize(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

// The absolute or root-relative path a link points at, or null when the
// href is not a local file (a URL, an app route, an anchor).
function linkPath(href: string): {
  path: string;
  absolute: boolean;
  lines: LineRange;
  workspaceOnly: boolean;
} | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?")) {
    return null;
  }
  if (SCHEME.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const scheme = url.protocol.slice(0, -1);
    if (scheme === "file" && !url.host) {
      const { path, lines } = splitLocation(decode(url.pathname) + url.hash);
      return { path, absolute: true, lines, workspaceOnly: false };
    }
    if (EDITOR_SCHEMES.has(scheme) && url.host === "file") {
      const { path, lines } = splitLocation(decode(url.pathname));
      return { path, absolute: true, lines, workspaceOnly: false };
    }
    return null;
  }
  if (trimmed.startsWith("//")) return null;
  const { path, lines } = splitLocation(decode(trimmed));
  return {
    path,
    absolute: path.startsWith("/"),
    lines,
    workspaceOnly: !looksLikeFile(path),
  };
}

export function fileLinkTarget(
  href: string,
  workspace: FileLinkWorkspace,
): ExperimentalFileOpenOptions | null {
  const link = linkPath(href);
  if (!link) return null;
  const root = workspace.root ? normalize(workspace.root) : null;
  const absolute = link.absolute
    ? normalize(link.path)
    : root
      ? normalize(`${root}/${link.path}`)
      : null;
  if (!absolute) return null;
  const location = link.lines
    ? link.lines.start === link.lines.end
      ? { kind: "line" as const, line: link.lines.start, column: null }
      : {
          kind: "range" as const,
          startLine: link.lines.start,
          endLine: link.lines.end,
        }
    : null;
  const prefix = root === "/" ? "/" : `${root}/`;
  if (root && absolute.startsWith(prefix)) {
    return {
      target: {
        kind: "workspace",
        environmentId: workspace.environmentId,
        path: absolute.slice(prefix.length),
      },
      location,
    };
  }
  if (link.workspaceOnly) return null;
  return {
    target: { kind: "host", hostId: workspace.hostId, path: absolute },
    location,
  };
}

// A capture-phase click handler for the element around a ThreadChat.
export function interceptFileLinks(
  workspace: FileLinkWorkspace | null,
  open: (options: ExperimentalFileOpenOptions) => boolean,
) {
  return (event: ReactMouseEvent) => {
    if (!workspace || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor =
      event.target instanceof Element ? event.target.closest("a[href]") : null;
    const href = anchor?.getAttribute("href");
    if (!href) return;
    const options = fileLinkTarget(href, workspace);
    if (!options || !open(options)) return;
    event.preventDefault();
    event.stopPropagation();
  };
}
