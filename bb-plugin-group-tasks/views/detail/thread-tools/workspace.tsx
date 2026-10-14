import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  ThreadChat,
  experimental_usePluginId,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import {
  ReviewView,
  FilesView,
  type Changes,
  type FileTreeChangesClient,
} from "file-tree-view";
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
import { TaskEmbedPanel } from "../../embed/index.js";
import { ThreadWorkflowsTab } from "../workflows.js";
import { usePolled, useThreadContext } from "./data.js";
import { ThreadInfo } from "./info.js";
import { ThreadChanges } from "./changes.js";
import { ThreadTerminal } from "./terminal.js";
import { ThreadBrowser, findBrowserTarget } from "./browser.js";
import { interceptFileLinks } from "./file-links.js";
import {
  newTabId,
  pluginPanelTabId,
  useThreadTabs,
  type ThreadTab,
} from "./tabs.js";

// A thread tab of the task's side panel follows the thread page. Chat comes
// first; the rest are the thread's own right-panel tabs (cmd+J on the
// thread page), read from and written to the same server list, so both
// places show the same tabs. Built-in tabs and the panels of plugins in this
// repo draw here; any other tab gets a card that opens it beside the task.

const CHAT = "chat";
const ACTIVE_PREFIX = "bb-tasks:thread-tab:";
const FILE_TREE_PLUGIN_ID = "file-tree";
const WORKFLOW_PLUGIN_ID = "workflow-graph";
// file-tree refreshes Review on its own realtime signal; this plugin polls.
const FILE_TREE_REFRESH_MS = 10_000;

interface KnownPanel {
  pluginId: string;
  actionId: string;
  title: string;
  icon: IconName;
}

function knownPanels(ownPluginId: string): KnownPanel[] {
  return [
    {
      pluginId: ownPluginId,
      actionId: "task",
      title: "Task",
      icon: "ListTodo",
    },
    {
      pluginId: WORKFLOW_PLUGIN_ID,
      actionId: "workflow",
      title: "Workflow",
      icon: "Workflow",
    },
    {
      pluginId: FILE_TREE_PLUGIN_ID,
      actionId: "files",
      title: "Files",
      icon: "Folder",
    },
    {
      pluginId: FILE_TREE_PLUGIN_ID,
      actionId: "changes",
      title: "Review",
      icon: "GitBranch",
    },
  ];
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

interface TabLook {
  title: string;
  icon: IconName;
  /** Info and Changes are icon-only and stay open, as on the thread page. */
  fixed: boolean;
}

function describe(
  tab: ThreadTab,
  panels: readonly KnownPanel[],
): TabLook | null {
  switch (tab.kind) {
    case "thread-info":
      return { title: "Info", icon: "Info", fixed: true };
    case "git-diff":
      return { title: "Changes", icon: "FileDiff", fixed: true };
    case "terminal":
      return { title: "Terminal", icon: "Terminal", fixed: false };
    case "browser":
      return {
        title: tab.title || tab.url || "Browser",
        icon: "Browser",
        fixed: false,
      };
    case "side-chat":
      return {
        title: tab.title || "Side chat",
        icon: "MessageSquare",
        fixed: false,
      };
    case "plugin-panel": {
      const known = panels.find(
        (panel) =>
          panel.pluginId === tab.pluginId && panel.actionId === tab.actionId,
      );
      return { title: tab.title, icon: known?.icon ?? "Puzzle", fixed: false };
    }
    case "workspace-file-preview":
    case "host-file-preview":
    case "thread-storage-file-preview":
      return { title: baseName(tab.path), icon: "File", fixed: false };
    case "attachment-file-preview":
      return { title: tab.name, icon: "File", fixed: false };
    case "new-tab":
      return null;
  }
}

function loadActive(threadId: string): string {
  try {
    return window.localStorage.getItem(ACTIVE_PREFIX + threadId) ?? CHAT;
  } catch {
    return CHAT;
  }
}

function storeActive(threadId: string, id: string): void {
  try {
    window.localStorage.setItem(ACTIVE_PREFIX + threadId, id);
  } catch {}
}

function StripButton({
  title,
  icon,
  selected,
  iconOnly,
  onSelect,
  onClose,
}: {
  title: string;
  icon: IconName;
  selected: boolean;
  iconOnly: boolean;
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
        {iconOnly ? null : (
          <span className="max-w-28 truncate font-medium">{title}</span>
        )}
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

/** A tab this panel cannot draw: open the thread beside the task instead. */
function OpenBesideCard({
  threadId,
  title,
  detail,
  extra,
}: {
  threadId: string;
  title: string;
  detail: string;
  extra?: ReactNode;
}) {
  const navigate = useBbNavigate();
  return (
    <div className="p-4">
      <div className="space-y-2 rounded-lg border border-border bg-card p-4">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-sm text-muted-foreground">{detail}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          {extra}
          <button
            type="button"
            className="rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-state-hover"
            onClick={() => navigate.toThread(threadId, { split: true })}
          >
            Open beside
          </button>
          <button
            type="button"
            className="rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-state-hover"
            onClick={() => navigate.toThread(threadId)}
          >
            Open thread page
          </button>
        </div>
      </div>
    </div>
  );
}

const changesOutput = z.custom<Changes | null>(() => true);

function useFileTreeClient(): {
  client: FileTreeChangesClient;
  revision: number;
} {
  const sdk = useSdk();
  const tick = usePolled(async () => Date.now(), [], FILE_TREE_REFRESH_MS);
  const client = useMemo<FileTreeChangesClient>(
    () => ({
      changes: (input) =>
        sdk.plugins.callRpc({
          pluginId: FILE_TREE_PLUGIN_ID,
          method: "changes",
          input,
          outputSchema: changesOutput,
        }),
    }),
    [sdk],
  );
  return { client, revision: tick.data ?? 0 };
}

function FileTreeChanges({ threadId }: { threadId: string }) {
  const { client, revision } = useFileTreeClient();
  return (
    <ReviewView threadId={threadId} client={client} revision={revision} />
  );
}

export function ThreadWorkspace({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const ownPluginId = experimental_usePluginId();
  const panels = useMemo(() => knownPanels(ownPluginId), [ownPluginId]);
  const context = useThreadContext(threadId);
  const serverTabs = useThreadTabs(threadId);
  const [active, setActiveState] = useState(() => loadActive(threadId));
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const plugins = usePolled(
    async (signal) =>
      menuOpen ? (await sdk.plugins.list({ signal })).plugins : undefined,
    [sdk, menuOpen],
  );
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

  const select = useCallback(
    (id: string) => {
      setActiveState(id);
      storeActive(threadId, id);
    },
    [threadId],
  );

  const visible = serverTabs.tabs.flatMap((tab) => {
    const look = describe(tab, panels);
    return look ? [{ tab, look }] : [];
  });
  const activeTab =
    active === CHAT
      ? null
      : (visible.find((entry) => entry.tab.id === active)?.tab ?? null);
  // A tab closed elsewhere falls back to Chat once the list has loaded.
  const showChat = active === CHAT || (serverTabs.loaded && !activeTab);

  const act = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };
  const addTab = (tab: ThreadTab) =>
    act(async () => {
      await serverTabs.change((tabs) =>
        tabs.some((item) => item.id === tab.id) ? [...tabs] : [...tabs, tab],
      );
      select(tab.id);
    });
  const closeTab = (id: string) =>
    act(async () => {
      await serverTabs.change((tabs) => tabs.filter((tab) => tab.id !== id));
      if (active === id) select(CHAT);
    });

  const openTerminal = (terminalId: string) => {
    const existing = serverTabs.tabs.find(
      (tab) => tab.kind === "terminal" && tab.terminalId === terminalId,
    );
    if (existing) select(existing.id);
    else
      void addTab({
        id: newTabId(),
        kind: "terminal",
        terminalId,
        target: { kind: "thread", threadId },
      });
  };
  const newTerminal = () =>
    act(async () => {
      const session = await sdk.terminals.create({
        scope: { kind: "thread", threadId },
        cols: 80,
        rows: 24,
      });
      openTerminal(session.id);
    });
  const openBrowser = (url?: string) =>
    act(async () => {
      const existing = serverTabs.tabs.find(
        (tab) => tab.kind === "browser" && tab.desktopTarget,
      );
      const hostId = context.data?.environment?.hostId;
      const target =
        existing?.kind === "browser" && existing.desktopTarget
          ? existing.desktopTarget
          : hostId
            ? await findBrowserTarget(sdk, hostId)
            : null;
      if (!target) throw new Error("This thread has no host for a browser.");
      const created = await sdk.experimental_desktopBrowsers.createTab({
        ...target,
        threadId,
        presentation: "hidden",
        ...(url ? { url } : {}),
      });
      await addTab({
        id: created.tab.tabId,
        kind: "browser",
        url: created.tab.url,
        title: created.tab.title || null,
        environmentId: null,
        desktopTarget: target,
      });
    });
  const openPanel = (panel: KnownPanel) => {
    const id = pluginPanelTabId(panel.pluginId, panel.actionId, null);
    if (serverTabs.tabs.some((tab) => tab.id === id)) {
      select(id);
      return;
    }
    void addTab({
      id,
      kind: "plugin-panel",
      pluginId: panel.pluginId,
      actionId: panel.actionId,
      paramsJson: null,
      title: panel.title,
    });
  };

  const environment = context.data?.environment ?? null;
  const onChatClick = interceptFileLinks(
    environment
      ? {
          environmentId: environment.id,
          hostId: environment.hostId,
          root: environment.path,
        }
      : null,
    navigate.experimental_openFilePreview,
  );
  let body: ReactNode;
  if (showChat) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col" onClickCapture={onChatClick}>
        <ThreadChat
          key={threadId}
          threadId={threadId}
          variant="compact"
          className="min-h-0 flex-1"
        />
      </div>
    );
  } else if (!activeTab) {
    body = null;
  } else if (
    (activeTab.kind === "thread-info" || activeTab.kind === "git-diff") &&
    !context.data
  ) {
    body = (
      <p className="p-4 text-sm text-muted-foreground">
        {context.error ?? "Loading…"}
      </p>
    );
  } else {
    body = renderTab(activeTab);
  }

  function renderTab(tab: ThreadTab): ReactNode {
    switch (tab.kind) {
      case "thread-info":
        return context.data ? <ThreadInfo context={context.data} /> : null;
      case "git-diff":
        return <ThreadChanges environment={environment} />;
      case "terminal":
        return <ThreadTerminal key={tab.id} terminalId={tab.terminalId} />;
      case "browser":
        return (
          <ThreadBrowser
            key={tab.id}
            threadId={threadId}
            tabId={tab.id}
            title={tab.title}
            url={tab.url}
            target={tab.desktopTarget ?? null}
            onOpenUrl={(url) => void openBrowser(url)}
            onClose={() => void closeTab(tab.id)}
          />
        );
      case "side-chat":
        return tab.threadId ? (
          <div
            className="flex min-h-0 flex-1 flex-col"
            onClickCapture={onChatClick}
          >
            <ThreadChat
              key={tab.threadId}
              threadId={tab.threadId}
              variant="compact"
              className="min-h-0 flex-1"
            />
          </div>
        ) : (
          <OpenBesideCard
            threadId={threadId}
            title={tab.title || "Side chat"}
            detail="This side chat has not started yet. Open it on the thread page."
          />
        );
      case "plugin-panel":
        if (tab.pluginId === ownPluginId && tab.actionId === "task") {
          return (
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              <TaskEmbedPanel
                threadId={threadId}
                params={
                  tab.paramsJson ? (JSON.parse(tab.paramsJson) as never) : null
                }
              />
            </div>
          );
        }
        if (
          tab.pluginId === WORKFLOW_PLUGIN_ID &&
          tab.actionId === "workflow"
        ) {
          return <ThreadWorkflowsTab threadId={threadId} />;
        }
        if (tab.pluginId === FILE_TREE_PLUGIN_ID && tab.actionId === "files") {
          return (
            <div className="min-h-0 flex-1">
              <FilesView threadId={threadId} />
            </div>
          );
        }
        if (
          tab.pluginId === FILE_TREE_PLUGIN_ID &&
          tab.actionId === "changes"
        ) {
          return (
            <div className="min-h-0 flex-1">
              <FileTreeChanges threadId={threadId} />
            </div>
          );
        }
        return (
          <OpenBesideCard
            threadId={threadId}
            title={tab.title}
            detail={`This panel of the ${tab.pluginId} plugin is shown only on the thread page.`}
          />
        );
      case "workspace-file-preview":
      case "host-file-preview":
      case "thread-storage-file-preview": {
        const fileTarget =
          tab.kind === "workspace-file-preview" && tab.environmentId
            ? {
                kind: "workspace" as const,
                environmentId: tab.environmentId,
                path: tab.path,
              }
            : tab.kind === "thread-storage-file-preview"
              ? {
                  kind: "thread-storage" as const,
                  threadId: tab.threadId ?? threadId,
                  path: tab.path,
                }
              : tab.kind === "host-file-preview" && tab.hostId
                ? { kind: "host" as const, hostId: tab.hostId, path: tab.path }
                : null;
        return (
          <OpenBesideCard
            threadId={threadId}
            title={baseName(tab.path)}
            detail={tab.path}
            extra={
              fileTarget ? (
                <button
                  type="button"
                  className="rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-state-hover"
                  onClick={() =>
                    navigate.experimental_openFilePreview({
                      target: fileTarget,
                      location: null,
                    })
                  }
                >
                  Open preview
                </button>
              ) : null
            }
          />
        );
      }
      case "attachment-file-preview":
        return (
          <OpenBesideCard
            threadId={threadId}
            title={tab.name}
            detail="This attachment preview is shown only on the thread page."
          />
        );
      case "new-tab":
        return null;
    }
  }

  const has = (kind: ThreadTab["kind"]) =>
    serverTabs.tabs.some((tab) => tab.kind === kind);
  const running = new Set(
    (plugins.data ?? [])
      .filter((plugin) => plugin.enabled && plugin.status === "running")
      .map((plugin) => plugin.id),
  );
  const offeredPanels = panels.filter(
    (panel) => panel.pluginId === ownPluginId || running.has(panel.pluginId),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border px-1.5">
        <div
          role="tablist"
          aria-label="Thread tools"
          className="flex min-w-0 items-center gap-0.5 overflow-x-auto"
        >
          <StripButton
            title="Chat"
            icon="MessageSquare"
            iconOnly
            selected={showChat}
            onSelect={() => select(CHAT)}
          />
          {visible.map(({ tab, look }) => (
            <StripButton
              key={tab.id}
              title={look.title}
              icon={look.icon}
              iconOnly={look.fixed}
              selected={!showChat && tab.id === activeTab?.id}
              onSelect={() => select(tab.id)}
              onClose={look.fixed ? undefined : () => void closeTab(tab.id)}
            />
          ))}
        </div>
        {/* Outside the scrolling list, so it stays visible with many tabs. */}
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
            <DropdownMenuItem onSelect={() => void openBrowser()}>
              <Icon name="Browser" className="size-3.5" />
              Browser
            </DropdownMenuItem>
            {!has("thread-info") ? (
              <DropdownMenuItem
                onSelect={() =>
                  void addTab({
                    id: "thread-info:thread-info:none",
                    kind: "thread-info",
                  })
                }
              >
                <Icon name="Info" className="size-3.5" />
                Info
              </DropdownMenuItem>
            ) : null}
            {!has("git-diff") ? (
              <DropdownMenuItem
                onSelect={() =>
                  void addTab({
                    id: "git-diff:git-diff:none",
                    kind: "git-diff",
                  })
                }
              >
                <Icon name="FileDiff" className="size-3.5" />
                Changes
              </DropdownMenuItem>
            ) : null}
            {offeredPanels.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Plugins</DropdownMenuLabel>
                {offeredPanels.map((panel) => (
                  <DropdownMenuItem
                    key={`${panel.pluginId}:${panel.actionId}`}
                    onSelect={() => openPanel(panel)}
                  >
                    <Icon name={panel.icon} className="size-3.5" />
                    {panel.title}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
            {terminals.data && terminals.data.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Thread terminals</DropdownMenuLabel>
                {terminals.data.map((session) => (
                  <DropdownMenuItem
                    key={session.id}
                    onSelect={() => openTerminal(session.id)}
                  >
                    <Icon name="Terminal" className="size-3.5" />
                    {session.title || "Terminal"}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => navigate.toThread(threadId, { split: true })}
            >
              <Icon name="ArrowUpRight" className="size-3.5" />
              More on the thread page…
            </DropdownMenuItem>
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
