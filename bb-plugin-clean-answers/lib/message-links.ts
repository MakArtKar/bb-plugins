// File links in a rewrite, which the plugin renders itself.
//
// bb resolves relative links in its own replies (`docs/notes.md`) against the
// thread's workspace and opens them in the preview panel. The rewrite is
// rendered outside the timeline message, so bb's `Markdown` there has no
// workspace: a relative link stayed a relative URL, and a click opened
// `/projects/<p>/threads/docs/...`, a broken thread page.
//
// `useMessageLinks` gives `Markdown` the workspace as `experimental_document`,
// so links become absolute `file://` links like in bb's replies, and opens
// them with the header's `experimental_openFilePreview`.
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { parseFileLink, relativeToRoot } from "@/lib/file-links";

export interface MessageDocument {
  threadId: string;
  rootPath: string;
  target: { kind: "workspace"; environmentId: string; path: string };
}

interface ThreadWorkspace {
  document: MessageDocument;
  hostId: string;
}

/**
 * `Markdown` resolves relative links from the document's folder; a reply has
 * no file, so its document is a name at the workspace root. The file is
 * never read.
 */
const ROOT_DOCUMENT = ".bb-agent-reply.md";

const resolved = new Map<string, ThreadWorkspace | null>();
const pending = new Map<string, Promise<ThreadWorkspace | null>>();

async function fetchWorkspace(sdk: ReturnType<typeof useSdk>, threadId: string): Promise<ThreadWorkspace | null> {
  const thread = await sdk.threads.get({ threadId, include: "environment" });
  const environment = "environment" in thread ? thread.environment : null;
  if (!environment?.path) return null;
  return {
    document: {
      threadId,
      rootPath: environment.path,
      target: { kind: "workspace", environmentId: environment.id, path: ROOT_DOCUMENT },
    },
    hostId: environment.hostId,
  };
}

function loadWorkspace(sdk: ReturnType<typeof useSdk>, threadId: string): Promise<ThreadWorkspace | null> {
  let request = pending.get(threadId);
  if (!request) {
    request = fetchWorkspace(sdk, threadId).then(
      (workspace) => {
        resolved.set(threadId, workspace);
        return workspace;
      },
      () => {
        // Not cached: the next mount asks again.
        pending.delete(threadId);
        return null;
      },
    );
    pending.set(threadId, request);
  }
  return request;
}

function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export interface MessageLinks {
  /** For `Markdown`'s `experimental_document`; undefined until the thread's workspace is known. */
  document: MessageDocument | undefined;
  /** For the element around the `Markdown`. */
  onClickCapture: (event: MouseEvent) => void;
}

/** Call it in the thread header's component tree: its navigate can open files. */
export function useMessageLinks(threadId: string): MessageLinks {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [workspace, setWorkspace] = useState(() => resolved.get(threadId) ?? null);
  useEffect(() => {
    if (resolved.has(threadId)) {
      setWorkspace(resolved.get(threadId) ?? null);
      return;
    }
    let live = true;
    void loadWorkspace(sdk, threadId).then((next) => {
      if (live) setWorkspace(next);
    });
    return () => {
      live = false;
    };
  }, [sdk, threadId]);

  const onClickCapture = useCallback(
    (event: MouseEvent) => {
      if (!workspace || event.defaultPrevented || !isPlainClick(event)) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const link = parseFileLink(anchor?.getAttribute("href") ?? "");
      if (!link) return;
      const relative = relativeToRoot(link.path, workspace.document.rootPath);
      const target =
        relative === null
          ? ({ kind: "host", hostId: workspace.hostId, path: link.path } as const)
          : ({ kind: "workspace", environmentId: workspace.document.target.environmentId, path: relative } as const);
      if (navigate.experimental_openFilePreview({ target, location: link.location })) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [navigate, workspace],
  );

  return { document: workspace?.document, onClickCapture };
}
