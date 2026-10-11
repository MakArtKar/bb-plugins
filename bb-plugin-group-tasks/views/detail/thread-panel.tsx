import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ThreadChat, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type OpenThread = (threadId: string) => void;

const OpenThreadContext = createContext<OpenThread | null>(null);

export const OpenThreadProvider = OpenThreadContext.Provider;

// Opens a thread from the task page. Inside a task page with a thread panel,
// the thread opens beside the task; elsewhere it falls back to navigation.
export function useOpenThread(): OpenThread {
  const navigate = useBbNavigate();
  return useContext(OpenThreadContext) ?? navigate.toThread;
}

const WIDTH_STORAGE_KEY = "bb-tasks:thread-panel-width";
const DEFAULT_WIDTH = 480;
const MIN_WIDTH = 320;
const MIN_TASK_WIDTH = 360;

function loadWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY));
    return Number.isFinite(stored) && stored >= MIN_WIDTH
      ? stored
      : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function storeWidth(width: number): void {
  try {
    window.localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {}
}

interface TaskSidePanelProps {
  title: string;
  /** Names the panel in the resize and close labels, e.g. "thread". */
  kind: string;
  /** Buttons before Close, e.g. "Open as a page". */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  onClose: () => void;
}

// The resizable panel beside the task; threads and workflows open in it.
export function TaskSidePanel({
  title,
  kind,
  actions,
  children,
  className,
  onClose,
}: TaskSidePanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(loadWidth);

  const startResize = useCallback((event: ReactPointerEvent) => {
    const panel = panelRef.current;
    const container = panel?.parentElement;
    if (!panel || !container) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const right = container.getBoundingClientRect().right;
    const maxWidth = Math.max(
      MIN_WIDTH,
      container.clientWidth - MIN_TASK_WIDTH,
    );
    let next = panel.getBoundingClientRect().width;
    const move = (moveEvent: PointerEvent) => {
      next = Math.min(maxWidth, Math.max(MIN_WIDTH, right - moveEvent.clientX));
      setWidth(next);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      storeWidth(next);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }, []);

  return (
    <aside
      ref={panelRef}
      style={{ width }}
      className={cn(
        "relative flex h-full min-h-0 max-w-[calc(100%-22.5rem)] shrink-0 flex-col rounded-lg border border-border bg-card shadow-2xs",
        className,
      )}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${kind} panel`}
        className="absolute inset-y-0 -left-2 z-10 w-2 cursor-col-resize touch-none"
        onPointerDown={startResize}
      />
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {title}
        </span>
        {actions}
        <button
          type="button"
          aria-label={`Close ${kind} panel`}
          title="Close"
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={onClose}
        >
          <Icon name="X" className="size-3.5" />
        </button>
      </div>
      {children}
    </aside>
  );
}

interface TaskThreadPanelProps {
  threadId: string;
  title: string;
  onClose: () => void;
  className?: string;
}

export function TaskThreadPanel({
  threadId,
  title,
  onClose,
  className,
}: TaskThreadPanelProps) {
  const navigate = useBbNavigate();
  return (
    <TaskSidePanel
      title={title}
      kind="thread"
      className={className}
      onClose={onClose}
      actions={
        <button
          type="button"
          aria-label="Open thread as a page"
          title="Open as a page"
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={() => navigate.toThread(threadId)}
        >
          <Icon name="ArrowUpRight" className="size-3.5" />
        </button>
      }
    >
      <ThreadChat
        key={threadId}
        threadId={threadId}
        variant="compact"
        className="min-h-0 flex-1"
      />
    </TaskSidePanel>
  );
}
