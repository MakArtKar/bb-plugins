// bb-plugin-file-tree — adds two entries to the thread right panel's new-tab
// Actions list:
// - "Files": the thread environment's file tree, loaded lazily; a click opens
//   the file in BB's preview.
// - "Last step": the diff between the workspace before and after the latest
//   agent turn (see server.ts for how the snapshots are taken).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_Diff as Diff,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { StepDiff, StepFile } from "./contract";
import type { rpcContract } from "./server";
import { HugeiconsIcon } from "@hugeicons/react";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import Folder01Icon from "@hugeicons/core-free-icons/Folder01Icon";
import FolderOpenIcon from "@hugeicons/core-free-icons/FolderOpenIcon";
import RefreshIcon from "@hugeicons/core-free-icons/RefreshIcon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const HIDDEN_NAMES = new Set([".git", ".DS_Store"]);

type Entry = { kind: "directory" | "file"; name: string; path: string };

interface Workspace {
  environmentId: string;
  hostId: string;
  root: string;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function sortEntries(entries: Entry[]): Entry[] {
  return entries
    .filter((entry) => !HIDDEN_NAMES.has(entry.name))
    .sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name, undefined, { numeric: true })
        : a.kind === "directory"
          ? -1
          : 1,
    );
}

/** Path of `absolute` relative to `root`, using `/` separators. */
function relativePath(root: string, absolute: string): string {
  const base = root.replace(/[\\/]+$/, "");
  return absolute.slice(base.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
}

// The host unmounts inactive panel tabs, so panel state lives outside the
// components. Expanded folders and collapsed diff files are also written to
// localStorage (per thread) and survive reloads; scroll offsets, workspaces,
// listings, and diffs are kept in memory for the session.
const memory = new Map<string, unknown>();
const STORAGE_PREFIX = "bb-file-tree:";

function readStored<T>(key: string, fallback: T): T {
  if (memory.has(key)) return memory.get(key) as T;
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (raw !== null) return JSON.parse(raw) as T;
  } catch {
    // Unavailable or corrupt storage: fall back to the default.
  }
  return fallback;
}

function writeStored(key: string, value: unknown, persist: boolean) {
  memory.set(key, value);
  if (!persist) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Quota or privacy mode: the in-memory copy still covers tab switches.
  }
}

/** A persisted set of paths with a toggle, e.g. expanded folders. */
function usePathSet(key: string) {
  const [paths, setPaths] = useState<ReadonlySet<string>>(() => {
    const stored = readStored<unknown>(key, []);
    return new Set(Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : []);
  });
  const toggle = useCallback(
    (path: string) => {
      setPaths((current) => {
        const next = new Set(current);
        if (!next.delete(path)) next.add(path);
        writeStored(key, [...next], true);
        return next;
      });
    },
    [key],
  );
  return { paths, toggle };
}

/** Restores a scroll container's offset once its content is `ready`. */
function useScrollMemory(key: string, ready: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (!ready || restored.current || !ref.current) return;
    restored.current = true;
    ref.current.scrollTop = readStored<number>(key, 0);
  }, [key, ready]);
  const onScroll = useCallback(() => {
    if (ref.current && restored.current) writeStored(key, ref.current.scrollTop, false);
  }, [key]);
  return { ref, onScroll };
}

const TreeState = createContext<{ expanded: ReadonlySet<string>; toggle: (path: string) => void }>({
  expanded: new Set(),
  toggle: () => undefined,
});

function useWorkspace(threadId: string) {
  const sdk = useSdk();
  const cacheKey = `workspace:${threadId}`;
  const [workspace, setWorkspace] = useState<Workspace | null>(() => readStored<Workspace | null>(cacheKey, null));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const thread = await sdk.threads.get({ threadId });
      const environmentId = thread.environmentId;
      if (!environmentId) throw new Error("This thread has no environment.");
      const environment = await sdk.environments.get({ environmentId });
      if (!environment.path || !environment.hostId) {
        throw new Error("The environment has no workspace path yet.");
      }
      return { environmentId, hostId: environment.hostId, root: environment.path };
    })().then(
      (value) => {
        if (cancelled) return;
        memory.set(cacheKey, value);
        setWorkspace((current) =>
          current && current.environmentId === value.environmentId && current.root === value.root ? current : value,
        );
      },
      (cause) => !cancelled && setError(errorText(cause)),
    );
    return () => {
      cancelled = true;
    };
  }, [sdk, threadId, cacheKey]);
  return { workspace, error };
}

function Directory({
  workspace,
  path,
  depth,
  refreshKey,
}: {
  workspace: Workspace;
  path: string;
  depth: number;
  refreshKey: number;
}) {
  const sdk = useSdk();
  const cacheKey = `listing:${workspace.hostId}:${path}`;
  const [entries, setEntries] = useState<Entry[] | null>(() => (memory.get(cacheKey) as Entry[] | undefined) ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    sdk.hosts
      .directory({ hostId: workspace.hostId, path, signal: controller.signal })
      .then(
        (listing) => {
          const sorted = sortEntries(listing.entries);
          memory.set(cacheKey, sorted);
          setEntries(sorted);
          setError(null);
        },
        (cause) => !controller.signal.aborted && setError(errorText(cause)),
      );
    return () => controller.abort();
  }, [sdk, workspace.hostId, path, refreshKey, cacheKey]);

  const indent = { paddingLeft: `${depth * 12 + 6}px` };
  if (error) {
    return (
      <div className="py-1 text-xs text-destructive" style={indent}>
        {error}
      </div>
    );
  }
  if (!entries) {
    return (
      <div className="py-1 text-xs text-muted-foreground" style={indent}>
        Loading…
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="py-1 text-xs text-muted-foreground" style={indent}>
        Empty
      </div>
    );
  }
  return (
    <ul role="group">
      {entries.map((entry) => (
        <TreeRow
          key={entry.path}
          entry={entry}
          workspace={workspace}
          depth={depth}
          refreshKey={refreshKey}
        />
      ))}
    </ul>
  );
}

function TreeRow({
  entry,
  workspace,
  depth,
  refreshKey,
}: {
  entry: Entry;
  workspace: Workspace;
  depth: number;
  refreshKey: number;
}) {
  const navigate = useBbNavigate();
  const { expanded, toggle } = useContext(TreeState);
  const isDirectory = entry.kind === "directory";
  const open = isDirectory && expanded.has(entry.path);
  const activate = useCallback(() => {
    if (isDirectory) {
      toggle(entry.path);
      return;
    }
    navigate.experimental_openFilePreview({
      target: {
        kind: "workspace",
        environmentId: workspace.environmentId,
        path: relativePath(workspace.root, entry.path),
      },
      location: null,
    });
  }, [isDirectory, toggle, navigate, workspace, entry.path]);

  return (
    <li role="treeitem" aria-expanded={isDirectory ? open : undefined}>
      <button
        type="button"
        onClick={activate}
        title={entry.path}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-sm py-[3px] pr-2 text-left text-[13px]",
          "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none",
        )}
        style={{ paddingLeft: `${depth * 12 + 6}px` }}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {isDirectory && (
            <HugeiconsIcon
              icon={open ? ArrowDown01Icon : ArrowRight01Icon}
              size={14}
            />
          )}
        </span>
        <HugeiconsIcon
          icon={isDirectory ? (open ? FolderOpenIcon : Folder01Icon) : File01Icon}
          size={15}
          className={cn(
            "shrink-0",
            isDirectory ? "text-primary" : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 truncate">{entry.name}</span>
      </button>
      {isDirectory && open && (
        <Directory
          workspace={workspace}
          path={entry.path}
          depth={depth + 1}
          refreshKey={refreshKey}
        />
      )}
    </li>
  );
}

function FilesPanel({ threadId }: PluginThreadPanelProps) {
  const { workspace, error } = useWorkspace(threadId);
  const [refreshKey, setRefreshKey] = useState(0);
  const { paths: expanded, toggle } = usePathSet(`expanded:${threadId}`);
  const scroll = useScrollMemory(`files-scroll:${threadId}`, workspace !== null);
  if (error) {
    return <div className="p-3 text-sm text-destructive">{error}</div>;
  }
  if (!workspace) {
    return <div className="p-3 text-sm text-muted-foreground">Loading…</div>;
  }
  const rootName = workspace.root.split(/[\\/]/).filter(Boolean).pop() ?? "/";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-1.5">
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium uppercase tracking-wide text-muted-foreground"
          title={workspace.root}
        >
          {rootName}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          aria-label="Refresh"
          onClick={() => setRefreshKey((value) => value + 1)}
        >
          <HugeiconsIcon icon={RefreshIcon} size={15} />
        </Button>
      </div>
      <div ref={scroll.ref} onScroll={scroll.onScroll} role="tree" className="min-h-0 flex-1 overflow-auto py-1">
        <TreeState.Provider value={{ expanded, toggle }}>
          <Directory
            workspace={workspace}
            path={workspace.root}
            depth={0}
            refreshKey={refreshKey}
          />
        </TreeState.Provider>
      </div>
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  A: "Added",
  D: "Deleted",
  M: "Modified",
  R: "Renamed",
  T: "Type changed",
};
const STATUS_CLASS: Record<string, string> = {
  A: "text-green-600 dark:text-green-400",
  D: "text-red-600 dark:text-red-400",
  R: "text-blue-600 dark:text-blue-400",
};

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function StepFileRow({ file, open, onToggle }: { file: StepFile; open: boolean; onToggle: () => void }) {
  const status = file.status[0] ?? "M";
  return (
    <li className="border-b last:border-b-0">
      <button
        type="button"
        onClick={onToggle}
        className="sticky top-0 z-10 flex w-full items-center gap-1.5 bg-background px-2 py-1.5 text-left text-[13px] hover:bg-accent"
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        <HugeiconsIcon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} className="shrink-0 text-muted-foreground" />
        <span className={cn("w-3 shrink-0 font-mono text-xs font-semibold", STATUS_CLASS[status])} title={STATUS_LABEL[status] ?? file.status}>
          {status}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        {!file.binary && (
          <span className="shrink-0 font-mono text-xs">
            <span className="text-green-600 dark:text-green-400">+{file.additions}</span>{" "}
            <span className="text-red-600 dark:text-red-400">−{file.deletions}</span>
          </span>
        )}
      </button>
      {open && (
        <div className="text-xs">
          {file.binary ? (
            <div className="px-3 py-2 text-muted-foreground">Binary file changed.</div>
          ) : file.patch === null ? (
            <div className="px-3 py-2 text-muted-foreground">Diff is too large to show.</div>
          ) : file.patch.includes("\n@@") ? (
            <Diff patch={file.patch} path={file.path} />
          ) : (
            <div className="px-3 py-2 text-muted-foreground">No content changes (mode or rename only).</div>
          )}
        </div>
      )}
    </li>
  );
}

function LastStepPanel({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const cacheKey = `diff:${threadId}`;
  const [diff, setDiff] = useState<StepDiff | null>(() => (memory.get(cacheKey) as StepDiff | undefined) ?? null);
  const { paths: collapsed, toggle } = usePathSet(`collapsed:${threadId}`);
  const scroll = useScrollMemory(`step-scroll:${threadId}`, diff !== null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const refetch = useCallback(() => {
    setLoading(true);
    rpc
      .call("lastStepDiff", { threadId })
      .then(
        (result) => {
          memory.set(cacheKey, result);
          setDiff(result);
          setError(null);
        },
        (cause) => setError(errorText(cause)),
      )
      .finally(() => setLoading(false));
  }, [rpc, threadId, cacheKey]);
  useEffect(refetch, [refetch]);
  useRealtime("last-step-changed", (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) refetch();
  });

  let summary: string;
  if (!diff) summary = loading ? "Loading…" : "";
  else if (diff.state === "none") summary = "No snapshot yet";
  else if (diff.running) summary = `Running · ${formatTime(diff.beforeAt)} → now`;
  else summary = `${formatTime(diff.beforeAt)} → ${diff.afterAt ? formatTime(diff.afterAt) : "now"}`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {summary}
          {diff?.state === "ready" && ` · ${diff.files.length}${diff.truncated ? "+" : ""} files`}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          aria-label="Refresh"
          disabled={loading}
          onClick={refetch}
        >
          <HugeiconsIcon icon={RefreshIcon} size={15} />
        </Button>
      </div>
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <div className="p-3 text-sm text-destructive">{error}</div>
        ) : diff?.state === "none" ? (
          <div className="p-3 text-sm text-muted-foreground">
            The next message you send will record the workspace state before the step.
          </div>
        ) : diff?.state === "ready" && diff.files.length === 0 ? (
          <div className="p-3 text-sm text-muted-foreground">The last step did not change any files.</div>
        ) : diff?.state === "ready" ? (
          <ul>
            {diff.files.map((file) => (
              <StepFileRow
                key={`${file.oldPath ?? ""}:${file.path}`}
                file={file}
                open={!collapsed.has(file.path)}
                onToggle={() => toggle(file.path)}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "last-step",
    title: "Last step",
    layout: "flush",
    component: LastStepPanel,
  });
  app.slots.threadPanelAction({
    id: "files",
    title: "Files",
    layout: "flush",
    component: FilesPanel,
  });
});
