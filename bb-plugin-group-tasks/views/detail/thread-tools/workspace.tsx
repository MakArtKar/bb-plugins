import { useCallback, useState } from "react";
import { ThreadChat, useSdk } from "@get-bb/plugin-sdk/app";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { errorMessage } from "../../../shared/errors.js";
import { usePolled, useThreadContext } from "./data.js";
import { ThreadInfo } from "./info.js";
import { ThreadChanges } from "./changes.js";
import { ThreadTerminal } from "./terminal.js";
import { ThreadBrowser } from "./browser.js";

// A thread tab of the task's side panel follows the thread page: Chat, then
// the right panel's Info and Changes, and "+" adds Terminal and Browser tabs.
type ToolTab =
  | { id: string; kind: "terminal"; terminalId: string; title: string }
  | { id: string; kind: "browser"; tabId: string | null };

interface ToolState {
  tools: ToolTab[];
  active: string;
}

const FIXED: { id: string; title: string; icon: IconName }[] = [
  { id: "chat", title: "Chat", icon: "MessageSquare" },
  { id: "info", title: "Info", icon: "Info" },
  { id: "changes", title: "Changes", icon: "FileDiff" },
];

const STORAGE_PREFIX = "bb-tasks:thread-tools:";
const DEFAULT_STATE: ToolState = { tools: [], active: "chat" };

function isToolTab(value: unknown): value is ToolTab {
  if (typeof value !== "object" || value === null) return false;
  const tab = value as Record<string, unknown>;
  if (typeof tab.id !== "string") return false;
  if (tab.kind === "terminal") {
    return typeof tab.terminalId === "string" && typeof tab.title === "string";
  }
  return (
    tab.kind === "browser" && (tab.tabId === null || typeof tab.tabId === "string")
  );
}

function loadState(threadId: string): ToolState {
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + threadId);
    if (!raw) return DEFAULT_STATE;
    const parsed = JSON.parse(raw) as { tools?: unknown; active?: unknown };
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.filter(isToolTab)
      : [];
    const ids = [...FIXED.map((tab) => tab.id), ...tools.map((tab) => tab.id)];
    const active =
      typeof parsed.active === "string" && ids.includes(parsed.active)
        ? parsed.active
        : "chat";
    return { tools, active };
  } catch {
    return DEFAULT_STATE;
  }
}

function storeState(threadId: string, state: ToolState): void {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + threadId, JSON.stringify(state));
  } catch {}
}

function useToolState(threadId: string) {
  const [state, setState] = useState(() => loadState(threadId));
  const update = useCallback(
    (change: (previous: ToolState) => ToolState) =>
      setState((previous) => {
        const next = change(previous);
        storeState(threadId, next);
        return next;
      }),
    [threadId],
  );
  return [state, update] as const;
}

function newId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function StripButton({
  title,
  icon,
  selected,
  onSelect,
  onClose,
}: {
  title: string;
  icon: IconName;
  selected: boolean;
  onSelect: () => void;
  onClose?: () => void;
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center rounded-md",
        selected
          ? "bg-secondary text-foreground"
          : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label={title}
        title={title}
        className={cn(
          "flex items-center gap-1.5 py-1 text-xs",
          onClose ? "pl-1.5 pr-0.5" : "px-1.5",
        )}
        onClick={onSelect}
      >
        <Icon name={icon} className="size-4" />
        {onClose ? (
          <span className="max-w-24 truncate font-medium">{title}</span>
        ) : null}
      </button>
      {onClose ? (
        <button
          type="button"
          aria-label={`Close ${title}`}
          title="Close tab"
          className="mr-1 rounded p-0.5 opacity-70 hover:opacity-100"
          onClick={onClose}
        >
          <Icon name="X" className="size-3" />
        </button>
      ) : null}
    </div>
  );
}

export function ThreadWorkspace({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const context = useThreadContext(threadId);
  const [state, update] = useToolState(threadId);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const terminals = usePolled(
    async (signal) =>
      menuOpen
        ? (
            await sdk.terminals.list({
              scope: { kind: "thread", threadId },
              signal,
            })
          ).sessions.filter((session) => session.status === "running")
        : undefined,
    [sdk, threadId, menuOpen],
  );

  const select = (id: string) => update((previous) => ({ ...previous, active: id }));
  const add = (tool: ToolTab) =>
    update((previous) => ({
      tools: [...previous.tools, tool],
      active: tool.id,
    }));
  const close = (id: string) =>
    update((previous) => ({
      tools: previous.tools.filter((tool) => tool.id !== id),
      active: previous.active === id ? "chat" : previous.active,
    }));

  const openTerminal = (terminalId: string, title: string) => {
    const existing = state.tools.find(
      (tool) => tool.kind === "terminal" && tool.terminalId === terminalId,
    );
    if (existing) select(existing.id);
    else add({ id: newId(), kind: "terminal", terminalId, title });
  };
  const newTerminal = async () => {
    setError(null);
    try {
      const session = await sdk.terminals.create({
        scope: { kind: "thread", threadId },
        cols: 80,
        rows: 24,
      });
      openTerminal(session.id, session.title || "Terminal");
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const activeTool = state.tools.find((tool) => tool.id === state.active);
  const environment = context.data?.environment ?? null;

  let body;
  if (state.active === "chat") {
    body = (
      <ThreadChat
        key={threadId}
        threadId={threadId}
        variant="compact"
        className="min-h-0 flex-1"
      />
    );
  } else if (!context.data) {
    body = (
      <p className="p-4 text-sm text-muted-foreground">
        {context.error ?? "Loading…"}
      </p>
    );
  } else if (state.active === "info") {
    body = <ThreadInfo context={context.data} />;
  } else if (state.active === "changes") {
    body = <ThreadChanges environment={environment} />;
  } else if (activeTool?.kind === "terminal") {
    body = <ThreadTerminal key={activeTool.id} terminalId={activeTool.terminalId} />;
  } else if (activeTool?.kind === "browser") {
    body = (
      <ThreadBrowser
        key={activeTool.id}
        threadId={threadId}
        hostId={environment?.hostId ?? null}
        tabId={activeTool.tabId}
        onTabChange={(tabId) =>
          update((previous) => ({
            ...previous,
            tools: previous.tools.map((tool) =>
              tool.id === activeTool.id ? { ...activeTool, tabId } : tool,
            ),
          }))
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        role="tablist"
        aria-label="Thread tools"
        className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-1.5"
      >
        {FIXED.map((tab) => (
          <StripButton
            key={tab.id}
            title={tab.title}
            icon={tab.icon}
            selected={state.active === tab.id}
            onSelect={() => select(tab.id)}
          />
        ))}
        {state.tools.map((tool) => (
          <StripButton
            key={tool.id}
            title={tool.kind === "terminal" ? tool.title : "Browser"}
            icon={tool.kind === "terminal" ? "Terminal" : "Browser"}
            selected={state.active === tool.id}
            onSelect={() => select(tool.id)}
            onClose={() => close(tool.id)}
          />
        ))}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="New tool tab"
              title="New tab"
              className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Icon name="Plus" className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => void newTerminal()}>
              <Icon name="Terminal" className="size-3.5" />
              New terminal
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => add({ id: newId(), kind: "browser", tabId: null })}
            >
              <Icon name="Browser" className="size-3.5" />
              Browser
            </DropdownMenuItem>
            {terminals.data && terminals.data.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Thread terminals</DropdownMenuLabel>
                {terminals.data.map((session) => (
                  <DropdownMenuItem
                    key={session.id}
                    onSelect={() =>
                      openTerminal(session.id, session.title || "Terminal")
                    }
                  >
                    <Icon name="Terminal" className="size-3.5" />
                    {session.title || "Terminal"}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {error ? (
        <p className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {body}
    </div>
  );
}
