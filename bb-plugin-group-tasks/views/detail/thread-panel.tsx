import { useCallback } from "react";
import {
  ThreadChat,
  experimental_useAppPanel,
  experimental_useFixedTabTarget,
  useBbNavigate,
  type ExperimentalPluginFixedTabReference,
  type JsonValue,
} from "@get-bb/plugin-sdk/app";
import { EmptyState } from "../../components/empty-state.js";
import { Icon } from "@/components/ui/icon";

export interface ThreadTabTarget {
  [key: string]: JsonValue;
  threadId: string;
  title: string | null;
}

function isThreadTabTarget(value: JsonValue): value is ThreadTabTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return (
    typeof value.threadId === "string" &&
    value.threadId.length > 0 &&
    (value.title === null || typeof value.title === "string")
  );
}

// The Thread tab in the Tasks page's right panel (cmd+J).
export const THREAD_TAB: ExperimentalPluginFixedTabReference<ThreadTabTarget> =
  {
    panelId: "tasks",
    id: "thread",
    experimental_target: { validate: isThreadTabTarget },
  };

type OpenThread = (threadId: string, title?: string | null) => void;

// Opens a task's thread. On the Tasks page the thread opens in the right
// panel's Thread tab, so the task stays in view. Other surfaces (the Task
// panel inside a thread) have no such tab and navigate to the thread.
export function useOpenThread(): OpenThread {
  const navigate = useBbNavigate();
  const appPanel = experimental_useAppPanel();
  return useCallback(
    (threadId, title = null) => {
      const opened = appPanel.openFixedTab({
        surface: { kind: "current" },
        tab: THREAD_TAB,
        target: { threadId, title },
      });
      if (!opened) navigate.toThread(threadId);
    },
    [appPanel, navigate],
  );
}

export function TaskThreadTab() {
  const navigate = useBbNavigate();
  const target = experimental_useFixedTabTarget(THREAD_TAB);
  if (!target) {
    return (
      <EmptyState
        icon="MessageSquare"
        title="No thread open"
        description="Open a thread from a task to see it here."
      />
    );
  }
  const { threadId, title } = target.target;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {title ?? "Thread"}
        </span>
        <button
          type="button"
          aria-label="Open thread as a page"
          title="Open as a page"
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={() => navigate.toThread(threadId)}
        >
          <Icon name="ArrowUpRight" className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="Close thread"
          title="Close"
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={target.clear}
        >
          <Icon name="X" className="size-3.5" />
        </button>
      </div>
      <ThreadChat
        key={threadId}
        threadId={threadId}
        variant="compact"
        className="min-h-0 flex-1"
      />
    </div>
  );
}
