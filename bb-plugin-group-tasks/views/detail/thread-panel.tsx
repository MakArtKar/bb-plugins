import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type OpenThread = (threadId: string) => void;

const OpenThreadContext = createContext<OpenThread | null>(null);

export const OpenThreadProvider = OpenThreadContext.Provider;

// Opens a thread from the task page. Inside a task page with a side panel,
// the thread opens as a tab beside the task; elsewhere it falls back to
// navigation.
export function useOpenThread(): OpenThread {
  const navigate = useBbNavigate();
  return useContext(OpenThreadContext) ?? navigate.toThread;
}

export type SidePanelTab =
  | { kind: "thread"; threadId: string }
  | { kind: "workflow"; workflowId: string; title: string };

export function sidePanelTabKey(tab: SidePanelTab): string {
  return tab.kind === "thread"
    ? `thread:${tab.threadId}`
    : `workflow:${tab.workflowId}`;
}

interface SidePanelState {
  tabs: SidePanelTab[];
  activeKey: string | null;
}

const EMPTY_STATE: SidePanelState = { tabs: [], activeKey: null };
const TABS_STORAGE_PREFIX = "bb-tasks:side-panel:";

function isSidePanelTab(value: unknown): value is SidePanelTab {
  if (typeof value !== "object" || value === null) return false;
  const tab = value as Record<string, unknown>;
  if (tab.kind === "thread") return typeof tab.threadId === "string";
  return (
    tab.kind === "workflow" &&
    typeof tab.workflowId === "string" &&
    typeof tab.title === "string"
  );
}

function loadTabs(taskId: string): SidePanelState {
  try {
    const raw = window.localStorage.getItem(TABS_STORAGE_PREFIX + taskId);
    if (!raw) return EMPTY_STATE;
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeKey?: unknown };
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs.filter(isSidePanelTab)
      : [];
    const keys = tabs.map(sidePanelTabKey);
    const activeKey =
      typeof parsed.activeKey === "string" && keys.includes(parsed.activeKey)
        ? parsed.activeKey
        : (keys[0] ?? null);
    return { tabs, activeKey };
  } catch {
    return EMPTY_STATE;
  }
}

function storeTabs(taskId: string, state: SidePanelState): void {
  try {
    const key = TABS_STORAGE_PREFIX + taskId;
    if (state.tabs.length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(state));
  } catch {}
}

export interface SidePanelTabs {
  tabs: readonly SidePanelTab[];
  active: SidePanelTab | null;
  /** Opens a tab, or focuses it when it is already open. */
  open: (tab: SidePanelTab) => void;
  select: (key: string) => void;
  close: (key: string) => void;
  closeAll: () => void;
}

// The tabs of one task's side panel. Every task keeps its own tabs, and
// they persist across reloads.
export function useSidePanelTabs(taskId: string): SidePanelTabs {
  const [state, setState] = useState(() => loadTabs(taskId));

  const update = useCallback(
    (change: (previous: SidePanelState) => SidePanelState) =>
      setState((previous) => {
        const next = change(previous);
        storeTabs(taskId, next);
        return next;
      }),
    [taskId],
  );

  const open = useCallback(
    (tab: SidePanelTab) =>
      update(({ tabs }) => {
        const key = sidePanelTabKey(tab);
        const index = tabs.findIndex((item) => sidePanelTabKey(item) === key);
        const next =
          index === -1
            ? [...tabs, tab]
            : tabs.map((item, i) => (i === index ? tab : item));
        return { tabs: next, activeKey: key };
      }),
    [update],
  );
  const select = useCallback(
    (key: string) => update(({ tabs }) => ({ tabs, activeKey: key })),
    [update],
  );
  const close = useCallback(
    (key: string) =>
      update(({ tabs, activeKey }) => {
        const index = tabs.findIndex((item) => sidePanelTabKey(item) === key);
        if (index === -1) return { tabs, activeKey };
        const next = tabs.filter((_, i) => i !== index);
        if (activeKey !== key) return { tabs: next, activeKey };
        const neighbour = next[Math.min(index, next.length - 1)];
        return {
          tabs: next,
          activeKey: neighbour ? sidePanelTabKey(neighbour) : null,
        };
      }),
    [update],
  );
  const closeAll = useCallback(() => update(() => EMPTY_STATE), [update]);

  const active =
    state.tabs.find((tab) => sidePanelTabKey(tab) === state.activeKey) ??
    null;
  return { tabs: state.tabs, active, open, select, close, closeAll };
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

export interface TaskSidePanelTab {
  key: string;
  title: string;
  icon: IconName;
}

interface TaskSidePanelProps {
  tabs: readonly TaskSidePanelTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onCloseTab: (key: string) => void;
  /** Buttons for the active tab before Close, e.g. "Open as a page". */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  onClose: () => void;
  /** Fills the page, hiding the task. */
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

// The resizable panel beside the task; threads and workflows open in it as
// tabs.
export function TaskSidePanel({
  tabs,
  activeKey,
  onSelect,
  onCloseTab,
  actions,
  children,
  className,
  onClose,
  expanded = false,
  onToggleExpanded,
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
      style={expanded ? undefined : { width }}
      className={cn(
        "relative flex h-full min-h-0 shrink-0 flex-col rounded-lg border border-border bg-card shadow-2xs",
        expanded ? "ml-3 flex-1" : "max-w-[calc(100%-22.5rem)]",
        className,
      )}
    >
      <div
        hidden={expanded}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side panel"
        className="absolute inset-y-0 -left-2 z-10 w-2 cursor-col-resize touch-none"
        onPointerDown={startResize}
      />
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pl-1.5 pr-2">
        <div
          role="tablist"
          aria-label="Side panel tabs"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const selected = tab.key === activeKey;
            return (
              <div
                key={tab.key}
                className={cn(
                  "group flex min-w-0 max-w-48 shrink-0 items-center rounded-md text-xs",
                  selected
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  title={tab.title}
                  className="flex min-w-0 items-center gap-1.5 py-1 pl-2 pr-1"
                  onClick={() => onSelect(tab.key)}
                >
                  <Icon name={tab.icon} className="size-3.5 shrink-0" />
                  <span className="truncate font-medium">{tab.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close ${tab.title}`}
                  title="Close tab"
                  className="mr-1 shrink-0 rounded p-0.5 opacity-70 hover:bg-state-hover hover:opacity-100"
                  onClick={() => onCloseTab(tab.key)}
                >
                  <Icon name="X" className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
        {actions}
        {onToggleExpanded ? (
          <button
            type="button"
            aria-label={expanded ? "Show the task" : "Expand side panel"}
            aria-pressed={expanded}
            title={expanded ? "Show the task" : "Expand"}
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
            onClick={onToggleExpanded}
          >
            <Icon
              name={expanded ? "Minimize2" : "Maximize2"}
              className="size-3.5"
            />
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Close side panel"
          title="Close all tabs"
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

export function OpenThreadPageButton({ threadId }: { threadId: string }) {
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      aria-label="Open thread as a page"
      title="Open as a page"
      className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
      onClick={() => navigate.toThread(threadId)}
    >
      <Icon name="ArrowUpRight" className="size-3.5" />
    </button>
  );
}
