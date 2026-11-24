// File links in an agent reply that the plugin renders itself.
//
// bb resolves relative links in its own replies (`docs/notes.md`) against the
// thread's workspace and opens them in the preview panel. The plugin renders
// the reply from an app overlay, outside the timeline message, so bb's
// `Markdown` there has no workspace and no file opener: a relative link stayed
// a relative URL (a click opened `/projects/<p>/threads/docs/...`, a broken
// thread page), and a file link did nothing.
//
// `useMessageLinks` gives `Markdown` the workspace as `experimental_document`,
// so links become absolute `file://` links like in bb's replies, and opens
// them itself. `useBbNavigate()` in the overlay cannot open files either, so
// `ThreadFileOpener`, an empty thread header action, lends the overlay the
// navigate of the thread's own surface.
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { useBbNavigate, useSdk, type PluginThreadHeaderActionProps } from "@get-bb/plugin-sdk/app";
import { parseFileLink, relativeToRoot } from "@/lib/file-links";

type Navigate = ReturnType<typeof useBbNavigate>;

/** Navigates of the mounted thread headers; a split view can show a thread twice. */
const openers = new Map<string, Navigate[]>();

/** Renders nothing; registers the thread surface's file opener for the overlay. */
export function ThreadFileOpener({ threadId }: PluginThreadHeaderActionProps) {
  const navigate = useBbNavigate();
  useEffect(() => {
    openers.set(threadId, [...(openers.get(threadId) ?? []), navigate]);
    return () => {
      const rest = (openers.get(threadId) ?? []).filter((item) => item !== navigate);
      if (rest.length > 0) openers.set(threadId, rest);
      else openers.delete(threadId);
    };
  }, [threadId, navigate]);
  return null;
}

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
        // Not cached: the next reply that mounts asks again.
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

/**
 * The `experimental_document` for the reply's `Markdown` (undefined until the
 * thread's workspace is known) and a click handler for the element around it.
 */
export function useMessageLinks(threadId: string): {
  document: MessageDocument | undefined;
  onClickCapture: (event: MouseEvent) => void;
} {
  const sdk = useSdk();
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
      const navigate = openers.get(threadId)?.at(-1);
      if (navigate?.experimental_openFilePreview({ target, location: link.location })) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [threadId, workspace],
  );

  return { document: workspace?.document, onClickCapture };
}
