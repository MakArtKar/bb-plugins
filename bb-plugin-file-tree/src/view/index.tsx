// The Files and Review panels of bb-plugin-file-tree, shared with the Tasks
// plugin, which shows them inside a thread tab of its task side panel.
// Review reads data through a FileTreeChangesClient, so each plugin uses its
// own RPC path; Files always calls file-tree's "directory" RPC. Runtime
// imports are React, the plugin SDK (the host provides both), zod, and the
// plugin's "@/" UI components; contract.ts is imported for types only. package.json here names it file-tree-view and lists it in
// bb.pluginTailwindContent, so a plugin that bundles it gets its classes.
import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { ChangedFile, Changes, ChangesTarget, Entry } from "../../contract";

import { patchHash, ReviewDiff, useApprovals, useReviewNotes, type ReviewNote } from "./review";
import { memory, readStored, readStoredRecord, writeStored } from "./storage";

export type { Changes, ChangesTarget } from "../../contract";
export { appendToDraft, listenReviewComments } from "./comments";

/**
 * How the Review view reads file-tree's "changes" RPC: file-tree calls its
 * own method, another plugin calls it through sdk.plugins.callRpc.
 */
export interface FileTreeChangesClient {
  changes(input: { threadId: string; repo: string; target: ChangesTarget }): Promise<Changes | null>;
}
import { HugeiconsIcon } from "@hugeicons/react";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import File01Icon from "@hugeicons/core-free-icons/File01Icon";
import Folder01Icon from "@hugeicons/core-free-icons/Folder01Icon";
import FolderOpenIcon from "@hugeicons/core-free-icons/FolderOpenIcon";
import ViewIcon from "@hugeicons/core-free-icons/ViewIcon";
import ViewOffSlashIcon from "@hugeicons/core-free-icons/ViewOffSlashIcon";
import RefreshIcon from "@hugeicons/core-free-icons/RefreshIcon";
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon";
import UnfoldLessIcon from "@hugeicons/core-free-icons/UnfoldLessIcon";
import UnfoldMoreIcon from "@hugeicons/core-free-icons/UnfoldMoreIcon";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

// Never shown, even with dotfiles on.
const HIDDEN_NAMES = new Set([".git", ".DS_Store"]);
const FILE_TREE_PLUGIN_ID = "file-tree";
const SHOW_DOTFILES_KEY = "show-dotfiles";
const listingOutput = z.custom<{ entries: Entry[] }>(() => true);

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

const TreeState = createContext<{ expanded: ReadonlySet<string>; toggle: (path: string) => void; showDotfiles: boolean }>({
  expanded: new Set(),
  toggle: () => undefined,
  showDotfiles: false,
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
  threadId,
  workspace,
  path,
  depth,
  refreshKey,
}: {
  threadId: string;
  workspace: Workspace;
  path: string;
  depth: number;
  refreshKey: number;
}) {
  const sdk = useSdk();
  const { showDotfiles } = useContext(TreeState);
  // The listing includes dotfiles; the toggle only filters what is drawn.
  const cacheKey = `listing:${workspace.hostId}:${path}`;
  const [listing, setListing] = useState<Entry[] | null>(() => (memory.get(cacheKey) as Entry[] | undefined) ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // file-tree's own RPC, also when the Tasks plugin draws this view: the
    // SDK's host listing hides dotfiles.
    sdk.plugins
      .callRpc({
        pluginId: FILE_TREE_PLUGIN_ID,
        method: "directory",
        input: { threadId, path },
        outputSchema: listingOutput,
        signal: controller.signal,
      })
      .then(
        (result) => {
          if (controller.signal.aborted) return;
          const sorted = sortEntries(result.entries);
          memory.set(cacheKey, sorted);
          setListing(sorted);
          setError(null);
        },
        (cause) => !controller.signal.aborted && setError(errorText(cause)),
      );
    return () => controller.abort();
  }, [sdk, threadId, path, refreshKey, cacheKey]);
  const entries = listing && (showDotfiles ? listing : listing.filter((entry) => !entry.name.startsWith(".")));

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
          threadId={threadId}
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
  threadId,
  entry,
  workspace,
  depth,
  refreshKey,
}: {
  threadId: string;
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
          threadId={threadId}
          workspace={workspace}
          path={entry.path}
          depth={depth + 1}
          refreshKey={refreshKey}
        />
      )}
    </li>
  );
}

export function FilesView({ threadId }: { threadId: string }) {
  const { workspace, error } = useWorkspace(threadId);
  const [refreshKey, setRefreshKey] = useState(0);
  const { paths: expanded, toggle } = usePathSet(`expanded:${threadId}`);
  const scroll = useScrollMemory(`files-scroll:${threadId}`, workspace !== null);
  const [showDotfiles, setShowDotfiles] = useState(() => readStored<boolean>(SHOW_DOTFILES_KEY, false) === true);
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
          className={cn("size-7 hover:text-foreground", showDotfiles ? "text-foreground" : "text-muted-foreground")}
          aria-label={showDotfiles ? "Hide dotfiles" : "Show dotfiles"}
          aria-pressed={showDotfiles}
          onClick={() =>
            setShowDotfiles((value) => {
              writeStored(SHOW_DOTFILES_KEY, !value, true);
              return !value;
            })
          }
        >
          <HugeiconsIcon icon={showDotfiles ? ViewIcon : ViewOffSlashIcon} size={15} />
        </Button>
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
        <TreeState.Provider value={{ expanded, toggle, showDotfiles }}>
          <Directory
            threadId={threadId}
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
  U: "Unmerged",
};
const STATUS_CLASS: Record<string, string> = {
  A: "text-green-600 dark:text-green-400",
  D: "text-red-600 dark:text-red-400",
  R: "text-blue-600 dark:text-blue-400",
  U: "text-amber-600 dark:text-amber-400",
};

/** Files open by default only in small diffs, like BB's own Diff tab. */
const AUTO_COLLAPSE_FILE_THRESHOLD = 10;

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** A file's approval: none, approved for its current diff, or approved before its diff changed. */
type Approval = "none" | "approved" | "stale";

interface ReviewContext {
  threadId: string;
  repo: string;
  notes: ReviewNote[];
  addNote: (note: ReviewNote) => void;
  removeNote: (id: string) => void;
  onSent: (where: "composer" | "queued") => void;
}

function FileRow({
  file,
  open,
  onToggle,
  approval,
  onApprove,
  review,
}: {
  file: ChangedFile;
  open: boolean;
  onToggle: () => void;
  approval: Approval;
  onApprove: (approved: boolean) => void;
  review: ReviewContext;
}) {
  const status = file.status[0] ?? "M";
  const approved = approval === "approved";
  return (
    <li className="border-b last:border-b-0">
      <div className="sticky top-0 z-10 flex items-center bg-background hover:bg-accent">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2 text-left text-[13px]"
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        >
          <HugeiconsIcon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} className="shrink-0 text-muted-foreground" />
          <span className={cn("w-3 shrink-0 font-mono text-xs font-semibold", STATUS_CLASS[status])} title={STATUS_LABEL[status] ?? file.status}>
            {status}
          </span>
          <span className={cn("min-w-0 flex-1 truncate font-mono text-xs", approved && "text-muted-foreground")}>
            {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          </span>
          {approval === "stale" && (
            <span className="shrink-0 text-[11px] text-amber-600 dark:text-amber-400" title="The diff changed after you approved this file">
              changed
            </span>
          )}
          {!file.binary && (
            <span className="shrink-0 font-mono text-xs">
              <span className="text-green-600 dark:text-green-400">+{file.additions}</span>{" "}
              <span className="text-red-600 dark:text-red-400">−{file.deletions}</span>
            </span>
          )}
        </button>
        <label
          className="flex shrink-0 cursor-pointer items-center py-1.5 pl-2 pr-2.5"
          title={approved ? "Approved — click to undo" : "Approve this file"}
        >
          <input
            type="checkbox"
            aria-label={`Approve ${file.path}`}
            checked={approved}
            onChange={(event) => onApprove(event.target.checked)}
            className="size-3.5 cursor-pointer accent-green-600"
          />
        </label>
      </div>
      {open && (
        <div className="text-xs">
          {file.binary ? (
            <div className="px-3 py-2 text-muted-foreground">Binary file changed.</div>
          ) : status === "U" && file.patch === null ? (
            <div className="px-3 py-2 text-muted-foreground">Unmerged path.</div>
          ) : file.patch === null ? (
            <div className="px-3 py-2 text-muted-foreground">Diff is too large to show.</div>
          ) : file.patch.includes("\n@@") ? (
            <ReviewDiff
              threadId={review.threadId}
              repo={review.repo}
              path={file.path}
              location={review.repo ? `${review.repo}/${file.path}` : file.path}
              patch={file.patch}
              sides={file.sides}
              notes={review.notes}
              onNoteAdded={review.addNote}
              onNoteRemoved={review.removeNote}
              onSent={review.onSent}
            />
          ) : (
            <div className="px-3 py-2 text-muted-foreground">No content changes (mode or rename only).</div>
          )}
        </div>
      )}
    </li>
  );
}

/** Persisted per-file open state; files without an entry use `defaultOpen`. */
function useOpenFiles(key: string, defaultOpen: boolean) {
  const [state, setState] = useState<Record<string, boolean>>(() => readStoredRecord<boolean>(key));
  const [loadedKey, setLoadedKey] = useState(key);
  if (loadedKey !== key) {
    setLoadedKey(key);
    setState(readStoredRecord<boolean>(key));
  }
  const isOpen = useCallback((path: string) => state[path] ?? defaultOpen, [state, defaultOpen]);
  const update = useCallback(
    (change: Record<string, boolean>) => {
      setState((current) => {
        const next = { ...current, ...change };
        writeStored(key, next, true);
        return next;
      });
    },
    [key],
  );
  const setOpen = useCallback((path: string, open: boolean) => update({ [path]: open }), [update]);
  const setAllOpen = useCallback(
    (paths: string[], open: boolean) => update(Object.fromEntries(paths.map((path) => [path, open]))),
    [update],
  );
  return { isOpen, setOpen, setAllOpen };
}

/** Identifies a file's diff; binary and oversized files have no patch to hash. */
function fileHash(file: ChangedFile): string {
  return patchHash(file.patch ?? `${file.status}:${file.oldPath ?? ""}:${file.additions}:${file.deletions}`);
}

function approvalOf(file: ChangedFile, approved: Record<string, string>): Approval {
  const stored = approved[file.path];
  if (stored === undefined) return "none";
  return stored === fileHash(file) ? "approved" : "stale";
}

function FileList({
  files,
  isOpen,
  setOpen,
  scrollKey,
  approvals,
  review,
}: {
  files: ChangedFile[];
  isOpen: (path: string) => boolean;
  setOpen: (path: string, open: boolean) => void;
  scrollKey: string;
  approvals: ReturnType<typeof useApprovals>;
  review: ReviewContext;
}) {
  const scroll = useScrollMemory(scrollKey, true);
  return (
    <div ref={scroll.ref} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-auto">
      <ul>
        {files.map((file) => {
          const approval = approvalOf(file, approvals.approved);
          return (
            <FileRow
              key={`${file.oldPath ?? ""}:${file.path}`}
              file={file}
              open={isOpen(file.path)}
              onToggle={() => setOpen(file.path, !isOpen(file.path))}
              approval={approval}
              onApprove={(approved) => {
                approvals.set(file.path, approved ? fileHash(file) : null);
                // Approving collapses the file; it stays one click away.
                if (approved) setOpen(file.path, false);
              }}
              review={review}
            />
          );
        })}
      </ul>
    </div>
  );
}

interface MenuOption {
  value: string;
  label: string;
  monoPrefix?: string;
  disabled?: boolean;
}

interface MenuSection {
  label?: string;
  options: MenuOption[];
}

function SelectMenu({
  value,
  sections,
  fallback,
  onChange,
  ariaLabel,
  className,
}: {
  value: string;
  sections: MenuSection[];
  /** Shown when `value` is not among the options (yet). */
  fallback: Omit<MenuOption, "value">;
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
}) {
  const selected = sections.flatMap((section) => section.options).find((option) => option.value === value) ?? fallback;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            "flex h-7 min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-transparent px-2 text-xs",
            "hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            className,
          )}
        >
          <span className="flex min-w-0 items-baseline gap-1.5" title={selected.label}>
            {selected.monoPrefix && <span className="shrink-0 font-mono text-muted-foreground">{selected.monoPrefix}</span>}
            <span className="truncate">{selected.label}</span>
          </span>
          <HugeiconsIcon icon={ArrowDown01Icon} size={14} className="shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-56 max-w-[min(32rem,var(--radix-popper-available-width))]">
        {sections.map((section, index) => (
          <Fragment key={section.label ?? index}>
            {index > 0 && <DropdownMenuSeparator />}
            {section.label && <DropdownMenuLabel>{section.label}</DropdownMenuLabel>}
            {section.options.map((option) => (
              <DropdownMenuItem
                key={option.value}
                disabled={option.disabled}
                onSelect={() => onChange(option.value)}
                className="justify-between"
              >
                <span className="flex min-w-0 items-baseline gap-1.5" title={option.label}>
                  {option.monoPrefix && <span className="shrink-0 font-mono text-muted-foreground">{option.monoPrefix}</span>}
                  <span className="truncate">{option.label}</span>
                </span>
                <HugeiconsIcon
                  icon={Tick02Icon}
                  size={14}
                  className={cn("shrink-0", option.value === value ? "opacity-100" : "opacity-0")}
                />
              </DropdownMenuItem>
            ))}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type Mode = Exclude<ChangesTarget["type"], "commit">;

const MODE_LABEL: Record<Mode, string> = {
  all: "All changes",
  committed: "Committed changes",
  uncommitted: "Uncommitted changes",
  "last-step": "Last step",
};
const GIT_MODES: Mode[] = ["all", "committed", "uncommitted", "last-step"];

interface Selection {
  /** "" for the workspace root, else a submodule path. */
  repo: string;
  target: ChangesTarget;
}

function targetValue(target: ChangesTarget): string {
  return target.type === "commit" ? `commit:${target.sha}` : target.type;
}

function targetFromValue(value: string): ChangesTarget {
  if (value.startsWith("commit:") && /^[0-9a-f]{4,64}$/.test(value.slice(7))) return { type: "commit", sha: value.slice(7) };
  return value in MODE_LABEL ? { type: value as Mode } : { type: "all" };
}

function readSelection(key: string): Selection {
  const stored = readStored<unknown>(key, null) as { repo?: unknown; target?: { type?: unknown; sha?: unknown } } | null;
  if (!stored || typeof stored.repo !== "string" || typeof stored.target?.type !== "string") return { repo: "", target: { type: "all" } };
  const { type, sha } = stored.target;
  return { repo: stored.repo, target: targetFromValue(type === "commit" ? `commit:${String(sha)}` : type) };
}

interface Loaded {
  key: string;
  /** Null when the thread has no workspace. */
  changes: Changes | null;
}

function ChangesSummary({ changes, target, approved }: { changes: Changes; target: ChangesTarget; approved: number }) {
  const { diff, repo } = changes;
  if (diff.state !== "ready") return null;
  const additions = diff.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = diff.files.reduce((sum, file) => sum + file.deletions, 0);
  let detail = "";
  if (target.type === "last-step" && diff.beforeAt !== null) {
    detail = diff.running
      ? `Running · ${formatTime(diff.beforeAt)} → now`
      : `${formatTime(diff.beforeAt)} → ${diff.afterAt ? formatTime(diff.afterAt) : "now"}`;
  } else if ((target.type === "all" || target.type === "committed") && repo.base) {
    detail = `vs ${repo.base.label} · ${repo.base.sha.slice(0, 7)}`;
  } else if (target.type === "uncommitted" && repo.head) {
    detail = `vs HEAD · ${repo.head}`;
  }
  const count = diff.files.length;
  return (
    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={detail || undefined}>
      {count}
      {diff.truncated ? "+" : ""} file{count === 1 ? "" : "s"}
      {(additions > 0 || deletions > 0) && (
        <>
          {" · "}
          <span className="text-green-600 dark:text-green-400">+{additions}</span>{" "}
          <span className="text-red-600 dark:text-red-400">−{deletions}</span>
        </>
      )}
      {detail && ` · ${detail}`}
      {count > 0 && (
        <>
          {" · "}
          <span className={cn(approved === count && "text-green-600 dark:text-green-400")}>
            {approved}/{count} approved
          </span>
        </>
      )}
    </span>
  );
}

/**
 * The Review panel: diffs with per-file approval and line comments.
 * `revision` changes when the last step's snapshots change; file-tree bumps
 * it on its "last-step-changed" signal, other plugins poll.
 */
export function ReviewView({
  threadId,
  client,
  revision = 0,
}: {
  threadId: string;
  client: FileTreeChangesClient;
  revision?: number;
}) {
  const selectionKey = `selection:${threadId}`;
  const [selection, setSelectionState] = useState<Selection>(() => readSelection(selectionKey));
  const setSelection = useCallback(
    (next: Selection) => {
      setSelectionState(next);
      writeStored(selectionKey, next, true);
    },
    [selectionKey],
  );
  const value = targetValue(selection.target);
  const dataKey = `changes:${threadId}:${selection.repo}:${value}`;
  // The latest response of any selection keeps the repository list and the
  // commit list on screen while another selection loads.
  const latestKey = `changes-latest:${threadId}`;
  const [latest, setLatest] = useState<Changes | null>(() => (memory.get(latestKey) as Changes | undefined) ?? null);
  const [result, setResult] = useState<Loaded | null>(null);
  const loaded = result?.key === dataKey ? result : ((memory.get(dataKey) as Loaded | undefined) ?? null);
  const changes = loaded?.changes ?? null;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);
  const approvals = useApprovals(`approved:${threadId}:${selection.repo}:${value}`);
  const { notes, add: addNote, remove: removeNote } = useReviewNotes(threadId);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  const onSent = useCallback((where: "composer" | "queued") => {
    setNotice(
      where === "composer"
        ? "Comment added to the thread's message box."
        : "Comment saved. It appears in the message box when you open the thread.",
    );
  }, []);

  const refetch = useCallback(() => {
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    client
      .changes({ threadId, repo: selection.repo, target: selection.target })
      .then(
        (response) => {
          if (id !== requestId.current) return;
          const next = { key: dataKey, changes: response };
          memory.set(dataKey, next);
          setResult(next);
          if (response) {
            memory.set(latestKey, response);
            setLatest(response);
          }
        },
        (cause) => id === requestId.current && setError(errorText(cause)),
      )
      .finally(() => id === requestId.current && setLoading(false));
    // revision only triggers a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, threadId, selection, dataKey, latestKey, revision]);
  useEffect(refetch, [refetch]);

  // Fall back when the stored repository is gone, or when the workspace is
  // not a git repository and only Last step can work.
  useEffect(() => {
    if (!changes) return;
    if (changes.repo.path !== selection.repo) {
      setSelection({ repo: changes.repo.path, target: selection.target.type === "commit" ? { type: "all" } : selection.target });
    } else if (!changes.repo.isGit && selection.target.type !== "last-step") {
      setSelection({ repo: selection.repo, target: { type: "last-step" } });
    }
  }, [changes, selection, setSelection]);

  const repos = latest?.repos ?? [];
  const repoInfo = changes?.repo ?? (latest?.repo.path === selection.repo ? latest.repo : null);
  const isGit = repoInfo?.isGit ?? true;
  const commits = repoInfo?.commits ?? [];

  const repoSections: MenuSection[] = [
    { options: repos.filter((repo) => !repo.path).map((repo) => ({ value: "", label: repo.name })) },
    {
      label: "Submodules",
      options: repos
        .filter((repo) => repo.path)
        .map((repo) => ({
          value: repo.path,
          label: repo.initialized ? repo.name : `${repo.name} (not checked out)`,
          disabled: !repo.initialized,
        })),
    },
  ];
  const modeSections: MenuSection[] = [
    { options: (isGit ? GIT_MODES : (["last-step"] as Mode[])).map((mode) => ({ value: mode, label: MODE_LABEL[mode] })) },
    ...(commits.length > 0
      ? [
          {
            label: "Commits",
            options: commits.map((commit) => ({
              value: `commit:${commit.sha}`,
              label: commit.subject || commit.shortSha,
              monoPrefix: commit.shortSha,
            })),
          },
        ]
      : []),
  ];
  const modeFallback =
    selection.target.type === "commit"
      ? { label: "Commit", monoPrefix: selection.target.sha.slice(0, 7) }
      : { label: MODE_LABEL[selection.target.type] };

  const diff = changes?.diff;
  const files = diff?.state === "ready" ? diff.files : [];
  const openFiles = useOpenFiles(`open:${threadId}:${selection.repo}:${value}`, files.length <= AUTO_COLLAPSE_FILE_THRESHOLD);
  // One button: collapse all while any file is open, else expand all.
  const anyOpen = files.some((file) => openFiles.isOpen(file.path));
  const foldLabel = anyOpen ? "Collapse all files" : "Expand all files";
  let body: ReactNode;
  if (error) {
    body = <div className="p-3 text-sm text-destructive">{error}</div>;
  } else if (!loaded) {
    body = <div className="p-3 text-sm text-muted-foreground">Loading…</div>;
  } else if (!changes) {
    body = <div className="p-3 text-sm text-muted-foreground">This thread has no workspace yet.</div>;
  } else if (diff?.state === "none") {
    body = <div className="p-3 text-sm text-muted-foreground">{diff.message}</div>;
  } else if (diff?.state === "ready" && diff.files.length === 0) {
    body = (
      <div className="p-3 text-sm text-muted-foreground">
        {selection.target.type === "last-step" ? "The last step did not change any files." : "No changes."}
      </div>
    );
  } else if (diff?.state === "ready") {
    body = (
      <FileList
        key={dataKey}
        files={diff.files}
        isOpen={openFiles.isOpen}
        setOpen={openFiles.setOpen}
        scrollKey={`changes-scroll:${dataKey}`}
        approvals={approvals}
        review={{ threadId, repo: selection.repo, notes, addNote, removeNote, onSent }}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-1.5 border-b px-2 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {repos.length > 1 && (
            <SelectMenu
              ariaLabel="Repository"
              value={selection.repo}
              sections={repoSections}
              fallback={{ label: selection.repo || "Workspace" }}
              onChange={(repo) =>
                setSelection({ repo, target: selection.target.type === "commit" ? { type: "all" } : selection.target })
              }
              className="min-w-0 flex-1 basis-32"
            />
          )}
          <SelectMenu
            ariaLabel="Changes to show"
            value={value}
            sections={modeSections}
            fallback={modeFallback}
            onChange={(next) => setSelection({ repo: selection.repo, target: targetFromValue(next) })}
            className="min-w-0 flex-[2] basis-40"
          />
          <span className="shrink-0" title={files.length > 0 ? foldLabel : undefined}>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground hover:text-foreground"
              aria-label={foldLabel}
              disabled={files.length === 0}
              onClick={() => openFiles.setAllOpen(files.map((file) => file.path), !anyOpen)}
            >
              <HugeiconsIcon icon={anyOpen ? UnfoldLessIcon : UnfoldMoreIcon} size={15} />
            </Button>
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label="Refresh"
            disabled={loading}
            onClick={refetch}
          >
            <HugeiconsIcon icon={RefreshIcon} size={15} />
          </Button>
        </div>
        {changes?.diff.state === "ready" && (
          <div className="flex min-w-0 items-center px-0.5">
            <ChangesSummary
              changes={changes}
              target={selection.target}
              approved={
                changes.diff.files.filter((file) => approvalOf(file, approvals.approved) === "approved").length
              }
            />
          </div>
        )}
        {notice && <div className="px-0.5 text-xs text-blue-600 dark:text-blue-400">{notice}</div>}
      </div>
      {diff?.state === "ready" && diff.files.length > 0 && !error ? (
        body
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">{body}</div>
      )}
    </div>
  );
}

