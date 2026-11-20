// Where a board file lives and how to read and write it through bb's files
// API. Workspace paths are resolved against the environment's worktree on the
// environment's host; host paths are absolute on the thread's host.
import type { PluginFileOpenerSource, useSdk } from "@get-bb/plugin-sdk/app";

type Sdk = ReturnType<typeof useSdk>;

export interface BoardLocation {
  hostId: string | undefined;
  /** Absolute path of the board on its host. */
  path: string;
  /** Writes are confined beneath this directory. */
  rootPath: string | undefined;
}

export interface BoardSnapshot {
  text: string;
  sha256: string;
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, "")}/${relative.replace(/^\/+/, "")}`;
}

export async function environmentRoot(sdk: Sdk, environmentId: string): Promise<{ hostId: string | undefined; path: string }> {
  const environment = await sdk.environments.get({ environmentId });
  if (!environment.path) throw new Error("The environment has no workspace path.");
  return { hostId: environment.hostId ?? undefined, path: environment.path };
}

export async function threadRoot(sdk: Sdk, threadId: string): Promise<{ environmentId: string; hostId: string | undefined; path: string }> {
  const thread = await sdk.threads.get({ threadId });
  if (!thread.environmentId) throw new Error("This thread has no workspace.");
  return { environmentId: thread.environmentId, ...(await environmentRoot(sdk, thread.environmentId)) };
}

/** Null when the source cannot be written (thread storage, unresolved project file). */
export async function resolveBoard(sdk: Sdk, path: string, source: PluginFileOpenerSource): Promise<BoardLocation | null> {
  if (source.kind === "workspace") {
    if (source.environmentId === null) return null;
    const root = await environmentRoot(sdk, source.environmentId);
    return { hostId: root.hostId, path: join(root.path, path), rootPath: root.path };
  }
  if (source.kind === "host") {
    let hostId: string | undefined;
    if (source.threadId !== null) {
      const thread = await sdk.threads.get({ threadId: source.threadId });
      if (thread.environmentId) hostId = (await environmentRoot(sdk, thread.environmentId)).hostId;
    }
    return { hostId, path, rootPath: undefined };
  }
  return null;
}

function decode(content: string, encoding: string | undefined): string {
  if (encoding !== "base64") return content;
  const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function readBoard(sdk: Sdk, location: BoardLocation): Promise<BoardSnapshot> {
  const file = await sdk.files.read({ hostId: location.hostId, path: location.path, rootPath: location.rootPath });
  const result = file as { content: string; contentEncoding?: string; sha256: string };
  return { text: decode(result.content, result.contentEncoding), sha256: result.sha256 };
}

export type WriteOutcome = { outcome: "written"; sha256: string } | { outcome: "conflict" };

export async function writeBoard(sdk: Sdk, location: BoardLocation, text: string, expectedSha256: string | null | undefined): Promise<WriteOutcome> {
  const saved = (await sdk.files.write({
    hostId: location.hostId,
    path: location.path,
    rootPath: location.rootPath,
    content: text,
    contentEncoding: "utf8",
    createParents: true,
    expectedSha256,
  })) as { outcome: string; sha256?: string };
  if (saved.outcome === "written" && saved.sha256) return { outcome: "written", sha256: saved.sha256 };
  return { outcome: "conflict" };
}

export const EMPTY_BOARD = JSON.stringify(
  {
    type: "excalidraw",
    version: 2,
    source: "bb-plugin-whiteboard",
    elements: [],
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    files: {},
  },
  null,
  2,
);
