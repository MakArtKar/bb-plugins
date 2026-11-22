// Parsing of the `file://` links that bb's `Markdown` renders for local files.
// Kept apart from message-links.ts so tests run without the bb app runtime.

export type FileLocation = { kind: "line"; line: number; column: null } | { kind: "range"; startLine: number; endLine: number };

/** `#L12`, `#L12-L20` or `#L12-20` at the end of a file link. */
function parseLocation(hash: string): FileLocation | null {
  const match = /^#L(\d+)(?:-L?(\d+))?$/u.exec(hash);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  return end > start ? { kind: "range", startLine: start, endLine: end } : { kind: "line", line: start, column: null };
}

/** The absolute path and location of a `file://` link, or null for other links. */
export function parseFileLink(href: string): { path: string; location: FileLocation | null } | null {
  if (!href.startsWith("file://")) return null;
  try {
    const url = new URL(href);
    if (url.host !== "") return null;
    return { path: decodeURIComponent(url.pathname), location: parseLocation(url.hash) };
  } catch {
    return null;
  }
}

/** The path relative to `root`, or null when the path is outside it. */
export function relativeToRoot(path: string, root: string): string | null {
  const base = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(base) && path.length > base.length ? path.slice(base.length) : null;
}
