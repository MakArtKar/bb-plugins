import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import { useAtom, useAtomValue } from "jotai";
import { Layers, Plus } from "lucide-react";
import { experimental_useSidebarThreads } from "@get-bb/plugin-sdk/app";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ActionMenuItem, ActionMenuSeparator } from "@/components/ui/action-menu-items";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { cn } from "@/lib/utils";
import {
  ALL_GROUPS_ID,
  groupTileLabel,
  type GroupAssignments,
  type ThreadGroup,
} from "../../shared/groups.js";
import {
  activeGroupIdAtom,
  groupAssignmentsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import { usePreferencesReady } from "../preferences/PreferencesSync.js";
import { GroupDialog, type GroupDraft } from "./GroupDialog.js";
import { RailItemsMenu } from "./RailItemsMenu.js";
import { ThreadGroupGlyph } from "./group-style.js";
import {
  useFollowActiveThread,
  useGroupAutoAssign,
} from "./useGroupAutoAssign.js";
import {
  useGroupResolver,
  useThreadGroupActions,
  useThreadGroupStats,
  type ThreadGroupStats,
} from "./useThreadGroups.js";

const TILES_HEIGHT_VAR = "--thread-groups-tiles-height";

/**
 * Pushes the list's sticky headers below the sticky tiles. bb positions them
 * from these custom properties on the sticky stack.
 */
const STICKY_OFFSET_CSS = `
[data-thread-groups-root] [data-sidebar-sticky-stack] {
  --bb-sidebar-sticky-label-top: calc(var(${TILES_HEIGHT_VAR}, 0px) + var(--bb-sidebar-sticky-stack-padding-top));
}
[data-thread-groups-root] [data-sidebar-sticky-stack] [data-sidebar-sticky-header="false"] {
  --bb-sidebar-sticky-project-top: calc(var(${TILES_HEIGHT_VAR}, 0px) + var(--bb-sidebar-sticky-stack-padding-top));
}
[data-thread-groups-root] [data-sidebar-sticky-stack]::before {
  top: var(${TILES_HEIGHT_VAR}, 0px);
}
`;

type GroupDialogState = { mode: "create" } | { mode: "edit"; group: ThreadGroup };

export function ThreadGroupsLayout({
  activeThreadId,
  children,
}: {
  activeThreadId: string | null;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tilesRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const tiles = tilesRef.current;
    if (root === null || tiles === null) return;
    const update = () =>
      root.style.setProperty(TILES_HEIGHT_VAR, `${tiles.offsetHeight}px`);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(tiles);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={rootRef} data-thread-groups-root="" className="relative">
      <style>{STICKY_OFFSET_CSS}</style>
      <div
        ref={tilesRef}
        className="sticky top-0 z-[70] border-b border-sidebar-border bg-sidebar px-2 pt-1 pb-2"
      >
        <GroupTiles activeThreadId={activeThreadId} />
      </div>
      {children}
    </div>
  );
}

function GroupTiles({ activeThreadId }: { activeThreadId: string | null }) {
  const groups = useAtomValue(threadGroupsAtom);
  const [activeGroupId, setActiveGroupId] = useAtom(activeGroupIdAtom);
  const [assignments, setAssignments] = useAtom(groupAssignmentsAtom);
  const preferencesReady = usePreferencesReady();
  const { status, threads, projects } = experimental_useSidebarThreads();
  const resolver = useGroupResolver(threads, projects);
  const stats = useThreadGroupStats(groups, threads, projects, resolver);
  const actions = useThreadGroupActions();
  const [dialog, setDialog] = useState<GroupDialogState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ThreadGroup | null>(null);

  const addAssignments = useCallback(
    (additions: GroupAssignments) =>
      setAssignments((current) => ({ ...current, ...additions })),
    [setAssignments],
  );
  useGroupAutoAssign({
    status,
    threads,
    projects,
    activeGroupId,
    assignments,
    ready: preferencesReady,
    onAssign: addAssignments,
  });
  useFollowActiveThread({
    activeThreadId,
    threads,
    activeGroupId,
    resolver,
    onSwitch: setActiveGroupId,
  });

  const handleSubmit = (draft: GroupDraft) => {
    if (dialog?.mode === "edit") {
      actions.update(dialog.group.id, draft);
    } else {
      setActiveGroupId(actions.create(draft));
    }
    setDialog(null);
  };

  return (
    <>
      <div
        role="tablist"
        aria-label="Thread groups"
        className="flex gap-1 overflow-x-auto [scrollbar-width:none]"
      >
        <AllGroupsMenu onCreate={() => setDialog({ mode: "create" })}>
          <GroupTile
            name="All"
            label="All"
            glyph={<Layers aria-hidden="true" strokeWidth={1.75} className="size-4" />}
            isActive={activeGroupId === ALL_GROUPS_ID}
            stats={stats.get(ALL_GROUPS_ID)}
            showActivity={false}
            onSelect={() => setActiveGroupId(ALL_GROUPS_ID)}
          />
        </AllGroupsMenu>
        {groups.map((group, index) => (
          <GroupTileMenu
            key={group.id}
            group={group}
            canMoveLeft={index > 0}
            canMoveRight={index < groups.length - 1}
            onEdit={() => setDialog({ mode: "edit", group })}
            onMove={(delta) => actions.move(group.id, delta)}
            onDelete={() => setDeleteTarget(group)}
          >
            <GroupTile
              name={group.name}
              label={groupTileLabel(group)}
              glyph={<ThreadGroupGlyph group={group} />}
              isActive={activeGroupId === group.id}
              stats={stats.get(group.id)}
              showActivity
              onSelect={() => setActiveGroupId(group.id)}
            />
          </GroupTileMenu>
        ))}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="New group"
              onClick={() => setDialog({ mode: "create" })}
              className="flex h-[52px] w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground/70 outline-none hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            >
              <Plus aria-hidden="true" strokeWidth={1.75} className="size-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">New group</TooltipContent>
        </Tooltip>
      </div>
      <GroupDialog
        group={dialog?.mode === "edit" ? dialog.group : null}
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        onSubmit={handleSubmit}
      />
      <ConfirmDeleteDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        {deleteTarget ? (
          <ConfirmDeleteDialogContent
            title={`Delete “${deleteTarget.name}”?`}
            description="Its projects and threads stay; they show in every group until you file them again."
            confirmLabel="Delete group"
            pending={false}
            onConfirm={() => {
              actions.remove(deleteTarget.id);
              setDeleteTarget(null);
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        ) : null}
      </ConfirmDeleteDialog>
    </>
  );
}

interface GroupTileProps
  extends Omit<ComponentPropsWithRef<"button">, "onSelect"> {
  name: string;
  label: string;
  glyph: ReactNode;
  isActive: boolean;
  stats: ThreadGroupStats | undefined;
  showActivity: boolean;
  onSelect: () => void;
}

/** Context menu triggers clone this with their props and ref; pass them on. */
function GroupTile({
  name,
  label,
  glyph,
  isActive,
  stats,
  showActivity,
  onSelect,
  className,
  ...triggerProps
}: GroupTileProps) {
  const activity = stats?.activity;
  const badge = showActivity && activity ? activityBadge(activity) : null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          {...triggerProps}
          type="button"
          role="tab"
          aria-selected={isActive}
          aria-label={name}
          data-thread-group-tile=""
          onClick={onSelect}
          className={cn(
            "relative flex h-[52px] min-w-10 flex-1 basis-0 flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-1 text-sidebar-foreground/70 outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
            isActive &&
              "border-sidebar-border bg-background text-sidebar-foreground shadow-xs hover:bg-background",
            className,
          )}
        >
          {glyph}
          <span
            className={cn(
              "max-w-full truncate text-[10.5px] leading-none",
              isActive && "font-medium",
            )}
          >
            {label}
          </span>
          {badge ? (
            <span
              aria-hidden="true"
              className={cn(
                "absolute top-1.5 right-1.5 size-1.5 rounded-full ring-2 ring-sidebar",
                badge.className,
              )}
            />
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="text-left">
        <div className="font-medium">{name}</div>
        {stats ? (
          <div className="opacity-75">
            {plural(stats.projectCount, "project")} ·{" "}
            {plural(stats.threadCount, "thread")}
          </div>
        ) : null}
        {badge ? <div className="opacity-75">{badge.label}</div> : null}
      </TooltipContent>
    </Tooltip>
  );
}

function activityBadge(activity: ThreadGroupStats["activity"]) {
  if (activity.pending) {
    return { className: "bg-amber-500", label: "Waiting for your input" };
  }
  if (activity.unreadError) {
    return { className: "bg-destructive", label: "Unread error" };
  }
  if (activity.working) {
    return { className: "bg-sky-500 animate-pulse", label: "Agent working" };
  }
  if (activity.unread) {
    return { className: "bg-muted-foreground", label: "Unread" };
  }
  return null;
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function AllGroupsMenu({
  children,
  onCreate,
}: {
  children: ReactNode;
  onCreate: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label="Groups actions">
        <ActionMenuItem surface="context" icon="FolderPlus" onSelect={onCreate}>
          New group…
        </ActionMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function GroupTileMenu({
  children,
  group,
  canMoveLeft,
  canMoveRight,
  onEdit,
  onMove,
  onDelete,
}: {
  children: ReactNode;
  group: ThreadGroup;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onEdit: () => void;
  onMove: (delta: -1 | 1) => void;
  onDelete: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label={`${group.name} actions`}>
        <ActionMenuItem surface="context" icon="Edit" onSelect={onEdit}>
          Edit group…
        </ActionMenuItem>
        <RailItemsMenu group={group} />
        {canMoveLeft ? (
          <ActionMenuItem
            surface="context"
            icon="ChevronLeft"
            onSelect={() => onMove(-1)}
          >
            Move left
          </ActionMenuItem>
        ) : null}
        {canMoveRight ? (
          <ActionMenuItem
            surface="context"
            icon="ChevronRight"
            onSelect={() => onMove(1)}
          >
            Move right
          </ActionMenuItem>
        ) : null}
        <ActionMenuSeparator surface="context" />
        <ActionMenuItem
          surface="context"
          icon="Trash2"
          variant="destructive"
          onSelect={onDelete}
        >
          Delete group
        </ActionMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
